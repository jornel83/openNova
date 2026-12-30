"""Durable Seedream and Spark image generation with frozen inputs and atomic publication."""
import base64
import binascii
from contextlib import closing
import fcntl
import hashlib
from io import BytesIO
import json
import math
import os
from pathlib import Path
import re
import time
import uuid

from PIL import Image, ImageOps

from tools import spark_api
from tools import spark_transport as transport
from tools.image import export
from tools.image.operations import (
    MAX_INPUT_BYTES, MAX_TOTAL_BYTES, OperationError, atomic_json, executor_runtime,
    freeze_reference as _freeze_reference, fsync_directory, identity, result_for, run_export, sha,
    validate_snapshot, verify_artifact,
)
from tools.image.providers import ark_provider as ark
from tools.image.providers import spark_provider as spark
from tools.image.schema import ContractError, FORMATS, SPARK_EDIT_MAX_INPUTS, absolute_path, normalize

ROOT = Path(__file__).resolve().parents[2]
MIN_PIXELS = 921600
MAX_PIXELS = 4624220
_OPERATION_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,99}')
_SPARK_TASK_ID = re.compile(r'h3-image-[0-9a-f]{32}')
_FIRST_SEED = 42


def _size(request):
    size = request.get('size')
    if size in ('1K', '1.5K', '2K'):
        return size
    if size:
        if not re.fullmatch(r'\d+x\d+', size):
            raise OperationError('unsupported_seedream_size')
        w, h = map(int, size.split('x'))
    elif 'width' in request:
        w, h = request['width'], request['height']
        if not MIN_PIXELS <= w * h <= MAX_PIXELS:
            # Ask the model to compose at the final aspect ratio even for thumbnails.
            scale = math.sqrt(1024**2 / (w * h))
            w, h = round(w * scale), round(h * scale)
    else:
        return '1K'
    if not MIN_PIXELS <= w * h <= MAX_PIXELS or not 1/16 <= w / h <= 16:
        raise OperationError('unsupported_seedream_size')
    return f'{w}x{h}'


def _request(arguments, workspace, *, spark_edit_frame=False, spark_reference=False, spark_white=False):
    req = normalize('image_generate', arguments, workspace, spark_edit_frame=spark_edit_frame,
                    spark_reference=spark_reference, spark_white=spark_white)
    suffix = FORMATS.get(Path(req['outputPath']).suffix.lower())
    if suffix not in ('jpeg', 'png', 'webp') or req.get('outputFormat', suffix) != suffix:
        raise OperationError('output_format_mismatch')
    if not req['prompt'].strip():
        raise OperationError('empty_image_prompt')
    req['outputFormat'] = suffix
    req.setdefault('references', [])
    if req['provider'] == 'spark':
        size = req.get('size', spark.SQUARE if req['mode'] == 'create' else None)
        if spark_reference:
            if spark.NATIVE_SIZES.get(size) != (req['width'], req['height']):
                raise OperationError('unsupported_spark_image_size')
        elif size == '2K':
            size = spark.SQUARE
        elif size == '1K':
            # Only a public edit without delivery dimensions needs to wait for
            # the frozen, orientation-corrected reference to select a canvas.
            if 'width' in req or req['mode'] == 'create':
                size = spark.one_k_size((req.get('width', 1), req.get('height', 1)))
        elif size is not None and size not in spark.H3_SIZES[req['mode']]:
            raise OperationError('unsupported_spark_image_size')
        limit = SPARK_EDIT_MAX_INPUTS if spark_edit_frame is True else 1
        if len(req['references']) > (0 if req['mode'] == 'create' else limit):
            raise OperationError('invalid_spark_image_reference_count')
        if req.get('watermark'):
            raise OperationError('unsupported_spark_image_watermark')
        if size is not None:
            req['size'] = size
        req['watermark'] = False
    else:
        req['size'] = _size(req)
        req.setdefault('watermark', True)
    return req


def _static_size(req):
    """Workbench Seedream uses an explicit native canvas and proportional delivery only."""
    size = req['size']
    if not re.fullmatch(r'[1-9][0-9]{2,4}x[1-9][0-9]{2,4}', size):
        raise OperationError('unsupported_seedream_size')
    w, h = map(int, size.split('x'))
    if (('width' in req and w * req['height'] != h * req['width']) or
            ('width' not in req and max(w, h) > export.MAX_OUTPUT_EDGE)):
        raise OperationError('unsupported_seedream_size')
    return w, h


def _project_path(path, workspace, state_dir):
    path = Path(path)
    if (not path.is_relative_to(workspace) or path == workspace or
            path.resolve() != path or path.is_relative_to(state_dir)):
        raise OperationError('invalid_project_media_path')
    return path


def _runtime(provider):
    return {**executor_runtime(), 'generationRevision': sha(__file__),
            'providerRevision': spark.revision() if provider == 'spark' else sha(ark.__file__)}


def _expected_hashes(value, references, workspace):
    if value is None:
        return {}
    if not isinstance(value, dict) or len(value) > len(references):
        raise OperationError('invalid_expected_reference_hashes')
    result = {}
    for name, digest in value.items():
        if (not isinstance(name, str) or not isinstance(digest, str)
                or not re.fullmatch(r'[0-9a-fA-F]{64}', digest)):
            raise OperationError('invalid_expected_reference_hashes')
        path = absolute_path(name, workspace)
        if path not in references or path in result:
            raise OperationError('invalid_expected_reference_hashes')
        result[path] = digest.lower()
    return result


def _seed_matches(data, key, expected):
    # Ellipsis means the field was absent. Explicit JSON null, bool and
    # integer-valued floats must not compare equal to an omitted or valid seed.
    if expected is ...:
        return key not in data
    return type(data.get(key)) is int and data[key] == expected


def _series_fields(series, operation_id, binding):
    if (not isinstance(series, dict) or set(series) != {'taskId', 'count', 'index', 'leaderOperationId'}
            or not isinstance(series['taskId'], str) or not _SPARK_TASK_ID.fullmatch(series['taskId'])
            or type(series['count']) is not int or not 2 <= series['count'] <= 4
            or type(series['index']) is not int or not 0 <= series['index'] < series['count']
            or not isinstance(series['leaderOperationId'], str) or not _OPERATION_ID.fullmatch(series['leaderOperationId'])
            or (series['leaderOperationId'] == operation_id) != (series['index'] == 0)
            or set(binding) != {'projectId', 'requestId'} or not all(binding.values())):
        raise OperationError('invalid_host_context')
    return dict(taskId=series['taskId'], seriesIndex=series['index'], seriesCount=series['count'])


def _follow_series(record, state_dir, target):
    """Use the leader's frozen inputs and original destination, even after a restart."""
    series = record['sparkSeries']
    folder = state_dir / series['leaderOperationId']
    path = folder / 'operation.json'
    if folder.is_symlink() or path.is_symlink() or not path.is_file():
        raise OperationError('image_operation_state_missing')
    leader = json.loads(path.read_text())
    generation = leader.get('generation', {})
    if (leader.get('operationId') != series['leaderOperationId'] or leader.get('tool') != 'image_generate'
            or leader.get('sparkSeries') != {**series, 'index': 0} or leader.get('sparkEditFrame') is not True
            or not _seed_matches(leader, 'sparkSeed', record.get('sparkSeed', ...))
            or leader.get('binding') != record['binding']
            or leader.get('expectedReferenceHashes') != record['expectedReferenceHashes']
            or {**leader['request'], 'outputPath': str(target)} != record['request']
            or leader['request']['outputPath'] == str(target)
            or generation.get('taskId') != series['taskId'] or generation.get('seriesIndex') != 0
            or generation.get('seriesCount') != series['count']
            or ('sparkImageVersion' in leader and
                (type(leader['sparkImageVersion']) is not int or leader['sparkImageVersion'] != 1
                 or 'sparkApi' not in leader or generation.get('size') != record['request'].get('size')))
            or not _seed_matches(generation, 'seed', record.get('sparkSeed', _FIRST_SEED))):
        raise OperationError('operation_id_conflict')
    if (generation.get('remoteCalls') != 1 or not leader.get('sparkReferenceSha256')
            or not (leader.get('sparkHost') or leader.get('sparkApi'))):
        raise OperationError('image_recovery_not_submitted')
    if identity(target.parent) != leader['parentIdentity']:
        raise OperationError('target_parent_changed')
    validate_snapshot(leader)
    if len(record['request']['references']) > 1:
        extras = leader.get('sparkAdditionalReferenceSha256')
        if not isinstance(extras, list) or len(extras) != len(record['request']['references']) - 1:
            raise OperationError('operation_id_conflict')
        record['sparkAdditionalReferenceSha256'] = extras
    record.update(stage='awaiting_provider', inputs=leader['inputs'], parentIdentity=leader['parentIdentity'],
                  sparkReferenceSha256=leader['sparkReferenceSha256'])
    if 'sparkApi' in leader or generation.get('transport') == 'api':
        if not leader.get('sparkApi') or generation.get('transport') != 'api' or 'sparkHost' in leader:
            raise OperationError('operation_id_conflict')
        record['sparkApi'] = leader['sparkApi']
        if 'sparkImageVersion' in leader:
            record['sparkImageVersion'] = leader['sparkImageVersion']
        record['generation']['transport'] = 'api'
    else:
        record['sparkHost'] = leader['sparkHost']
    record['generation']['status'] = 'submitted'


def _prepare(record, directory, workspace, state_dir):
    req = record['request']
    target = _project_path(req['outputPath'], workspace, state_dir)
    if target.exists() or target.is_symlink():
        raise OperationError('media_target_exists')
    if not target.parent.is_dir():
        raise OperationError('target_parent_missing')
    if record.get('sparkSeries', {}).get('index', 0) > 0:
        return _follow_series(record, state_dir, target)
    inputs = []
    snapshots = directory / 'inputs'
    snapshots.mkdir(mode=0o700, exist_ok=True)
    for i, name in enumerate(req['references']):
        path = _project_path(name, workspace, state_dir)
        ext = path.suffix.lower()
        if FORMATS.get(ext) not in ('png', 'jpeg', 'webp'):
            raise OperationError('unsupported_image_reference_format')
        snap = snapshots / f'{i:03d}{ext}'
        # Only the pre-POST phase may recapture references after interruption.
        if snap.exists() and not snap.is_symlink():
            snap.unlink()
        item = _freeze_reference(path, workspace, snap)
        if req['provider'] == 'spark' and i and item['bytes'] > 8 * 1024 * 1024:
            raise OperationError('inputs_too_large', {'index': i})
        expected_hash = record.get('expectedReferenceHashes', {}).get(name)
        if expected_hash and item['sha256'] != expected_hash:
            raise OperationError('reference_version_changed', {'index': i})
        if sum(source['bytes'] for source in inputs) + item['bytes'] > MAX_TOTAL_BYTES:
            raise OperationError('inputs_too_large')
        if record.get('staticImage'):
            metadata = export._read(snap, upright_photo=True, pixel_budget=36_000_000).metadata
            if i == 0:
                width, height = _static_size(req)
                if metadata['width'] * height != metadata['height'] * width:
                    raise OperationError('seedream_reference_size_mismatch')
        else:
            metadata = export.inspect_media(snap)
        w, h = metadata['width'], metadata['height']
        if (metadata['frames'] != 1 or min(w, h) <= 14 or
                w*h > 36_000_000 or not 1/16 <= w/h <= 16):
            raise OperationError('invalid_spark_reference' if req['provider'] == 'spark'
                                 else 'invalid_seedream_reference')
        inputs.append({**item, 'format': metadata['format']})
    record.update(stage='prepared', inputs=inputs, parentIdentity=identity(target.parent))


def _upright_reference(data, format_name):
    """Encode EXIF rotation without cropping or relying on the provider to apply it."""
    with Image.open(BytesIO(data)) as source:
        if source.getexif().get(274, 1) == 1:
            return data, format_name
        image = ImageOps.exif_transpose(source)
        image = image.convert('RGBA' if 'A' in image.getbands() or 'transparency' in image.info else 'RGB')
        image.info.clear()
        output = BytesIO()
        image.save(output, 'PNG')
        return output.getvalue(), 'png'


def _payload(record):
    req = record['request']
    body = {k: req[k] for k in ('model', 'prompt', 'size', 'watermark')}
    body.update(output_format='png', response_format='url', background='opaque')
    refs = []
    validate_snapshot(record)
    static = record.get('staticImage')
    if static and [ref['originalPath'] for ref in record['inputs']] != req['references']:
        raise OperationError('input_snapshot_changed')
    total = 0
    for ref in record['inputs']:
        data = Path(ref['snapshotPath']).read_bytes()
        if hashlib.sha256(data).hexdigest() != ref['sha256']:
            raise OperationError('input_snapshot_changed')
        format_name = ref['format']
        if static:
            if ref['sha256'] != record['expectedReferenceHashes'][ref['originalPath']]:
                raise OperationError('input_snapshot_changed')
            data, format_name = _upright_reference(data, format_name)
            total += len(data)
            if len(data) > MAX_INPUT_BYTES or total > MAX_TOTAL_BYTES:
                raise OperationError('inputs_too_large')
        refs.append(f"data:image/{format_name};base64," + base64.b64encode(data).decode('ascii'))
    if refs:
        body['image'] = refs[0] if len(refs) == 1 else refs
    return body


def _spark_pending(record, path, *, reason=None):
    # Before the job PUT, only hash-addressed input uploads can have happened.
    # Keep this durable distinction even if a connection drops or the app exits.
    uploading = record['generation'].get('status') == 'uploading'
    record.update(status='pending', stage='submitting_spark' if uploading else 'awaiting_provider')
    if reason:
        record['error'] = {'code': reason}
    else:
        record.pop('error', None)
    atomic_json(path, record)
    return result_for(record)


def _series_output(state, series):
    """Validate the entire published prefix before consuming any one item."""
    count, index = series['count'], series['index']
    outputs = state.get('outputs', [])
    if (type(state.get('count')) is not int or state['count'] != count
            or not isinstance(outputs, list) or len(outputs) > count
            or (state['status'] == 'queued' and outputs)
            or (state['status'] == 'succeeded' and len(outputs) != count)):
        return None
    for i, item in enumerate(outputs):
        if (not isinstance(item, dict) or set(item) != {'index', 'seed', 'bytes', 'sha256'}
                or type(item['index']) is not int or item['index'] != i
                or type(item['seed']) is not int or item['seed'] != state.get('seed', _FIRST_SEED) + i
                or type(item['bytes']) is not int or not 0 < item['bytes'] <= MAX_INPUT_BYTES
                or not isinstance(item['sha256'], str) or not re.fullmatch(r'[0-9a-f]{64}', item['sha256'])):
            return None
    if index >= len(outputs):
        return state
    # A later interruption does not invalidate an already published slot.
    return dict(status='succeeded', bytes=outputs[index]['bytes'], sha256=outputs[index]['sha256'])


def _spark_inputs(record):
    req, gen = record['request'], record['generation']
    validate_snapshot(record)
    independent = req['mode'] == 'reference'
    if independent or record.get('sparkWhite'):
        if (record.get('sparkReference', False) is not independent or
                record.get('sparkWhite', False) is not (req['mode'] == 'edit') or
                [f['originalPath'] for f in record['inputs']] != req['references'] or
                any(f['sha256'] != record['expectedReferenceHashes'].get(f['originalPath'])
                    for f in record['inputs'])):
            raise OperationError('input_snapshot_changed')
        # Decode exactly the approved bytes. Repeated roles share an encoding
        # but keep their individual positions in the worker's reference list.
        encoded = {}
        inputs = []
        for index, item in enumerate(record['inputs']):
            digest = item['sha256']
            base = not independent and index == 0
            key = (digest, base)
            if key not in encoded:
                with open(item['snapshotPath'], 'rb') as source:
                    data = source.read(MAX_INPUT_BYTES + 1)
                if len(data) != item['bytes'] or hashlib.sha256(data).hexdigest() != digest:
                    raise OperationError('input_snapshot_changed')
                if independent:
                    encoded[key] = spark.prepare_independent_reference(data)
                elif base:
                    encoded[key], _ = spark.prepare_reference(data, gen['size'], frame=True, white=True)
                else:
                    encoded[key] = spark.prepare_additional_reference(data, gen['size'], white=True)
            inputs.append(encoded[key])
        return inputs
    if not record['inputs']:
        return []
    reference, gen['size'] = spark.prepare_reference(
        record['inputs'][0]['snapshotPath'], req.get('size'), frame=record.get('sparkEditFrame', False))
    return [reference, *(spark.prepare_additional_reference(item['snapshotPath'], gen['size'])
                         for item in record['inputs'][1:])]


def _api_state(record, path, client, inputs, hook, cancel_check):
    gen = record['generation']
    task_id = gen['taskId']
    if not isinstance(task_id, str) or not _SPARK_TASK_ID.fullmatch(task_id) or 'sparkHost' in record:
        raise OperationError('operation_id_conflict')
    info = client.check(record.get('sparkApi'), gen['model'])
    if record['stage'] != 'submitting_spark':
        return client.status(task_id)
    # New submissions carry an explicit canvas. Old accepted jobs take only
    # the status path above, independent of changes to the deployed size list.
    if record.get('sparkImageVersion') != 1:
        raise OperationError('image_recovery_not_submitted')
    if (gen.get('status') != 'uploading' or gen.get('seriesIndex', 0) != 0
            or record['runtime'] != _runtime('spark')):
        raise OperationError('image_operation_state_invalid')
    target = Path(record['request']['outputPath'])
    if target.exists() or target.is_symlink() or identity(target.parent) != record['parentIdentity']:
        raise OperationError('target_changed')
    # A restarted upload reuses the frozen files, never the editable originals.
    if inputs is None:
        inputs = _spark_inputs(record)
    payload = spark.api_payload(record)
    if [hashlib.sha256(data).hexdigest() for data in inputs] != payload['references']:
        raise OperationError('input_snapshot_changed')
    mode = 'multi' if len(inputs) > 1 and payload['mode'] == 'edit' else payload['mode']
    spark.require_delivery_size(record['request'], gen['size'])
    spark_api.check_h3_size(info, mode, gen['size'], spark.H3_SIZES)

    def check_active():
        if cancel_check and cancel_check():
            gen.update(status='not_submitted', remoteCalls=0)
            raise OperationError('media_cancelled')

    for digest, data in zip(payload['references'], inputs):
        check_active()
        client.upload(digest, data)
    if inputs:
        # Uploads may span an identity or capability change.
        info = client.check(record['sparkApi'], gen['model'])
        spark_api.check_h3_size(info, mode, gen['size'], spark.H3_SIZES)
    check_active()
    # Once this boundary is crossed, all further invocations are GET-only.
    # A crash here, an ambiguous PUT or even a 404 must never trigger a replay.
    gen['status'] = 'submitted'
    record['stage'] = 'awaiting_provider'
    record.pop('error', None)
    atomic_json(path, record)
    if hook:
        hook('after_reserve')
    try:
        return client.submit(task_id, payload)
    except spark_api.ApiError as error:
        # Only a definite refusal of this first PUT proves non-admission.
        # Permission errors on later reads must not discard a known job.
        if error.code in ('spark_api_unsupported_h3_size', 'spark_api_invalid_reference_size',
                          'spark_api_quota_daily', 'spark_api_queue_full', 'spark_api_forbidden',
                          'spark_api_unauthorized', 'spark_api_storage_full', 'spark_api_rate_limited'):
            gen.update(status='not_submitted', remoteCalls=0)
        raise


def _spark_step(record, path, *, submit, hook=None, cancel_check=None):
    """Reserve an ID and destination before the first remote write."""
    req, gen = record['request'], record['generation']
    series = record.get('sparkSeries')
    client = inputs = None
    if submit:
        if series and series['index'] != 0:
            raise OperationError('invalid_host_context')
        use_api = spark_api.configured()
        if (req['mode'] == 'reference' or record.get('sparkWhite')) and not use_api:
            raise OperationError('spark_api_disconnected')
        inputs = _spark_inputs(record)
        spark.require_delivery_size(req, gen['size'])
        digests = [hashlib.sha256(data).hexdigest() for data in inputs]
        if len(digests) > 1:
            record['sparkAdditionalReferenceSha256'] = digests[1:]
        task_id = series['taskId'] if series else 'h3-image-' + uuid.uuid4().hex
        if use_api:
            client = spark_api.Client.from_fd()
            record['sparkApi'] = client.binding
            record['sparkImageVersion'] = 1
            gen['transport'] = 'api'
        else:
            if gen['size'] != spark.SQUARE and not (req['mode'] == 'edit' and gen['size'] == spark.PORTRAIT):
                raise OperationError('unsupported_spark_image_size')
            record['sparkHost'] = spark.host()
        record.update(stage='submitting_spark', sparkReferenceSha256=digests[0] if digests else None)
        gen.update(status='uploading' if client else 'submitted', taskId=task_id, remoteCalls=1)
        atomic_json(path, record)
        if hook and not client:
            hook('after_reserve')
    task_id = gen['taskId']
    resuming_output = 'sparkDownload' in record or gen.get('status') == 'downloading'
    if 'sparkApi' in record or gen.get('transport') == 'api':
        try:
            client = client or spark_api.Client.from_fd()
            if resuming_output:
                if record['stage'] != 'awaiting_provider':
                    raise OperationError('image_operation_state_invalid')
                # Older pending downloads have no pinned digest. They still
                # need fresh authorization and the original receipt by GET.
                client.image_output = record.get('sparkDownload', {})
            state = _api_state(record, path, client, inputs, hook, cancel_check)
        except spark_api.ApiError as error:
            if (gen.get('status') in ('uploading', 'not_submitted') and
                    error.code in ('spark_api_unsupported_h3_size', 'spark_api_invalid_reference_size')):
                gen.update(status='not_submitted', remoteCalls=0)
                raise OperationError('unsupported_spark_image_size' if error.code == 'spark_api_unsupported_h3_size'
                                     else 'spark_reference_size_mismatch') from None
            if gen.get('status') == 'not_submitted':
                raise OperationError(error.code) from None
            if error.code == 'spark_api_missing':
                return _record_unknown(record, path, reason='spark_image_submit_unconfirmed')
            if error.code in ('spark_api_conflict', 'spark_api_expired', 'spark_api_invalid_response'):
                return _record_unknown(record, path, reason=error.code)
            reason = error.code
            if reason == 'spark_api_unavailable' and resuming_output and client is None:
                reason = 'spark_api_disconnected'
            if reason == 'spark_api_unavailable' and gen.get('status') == 'submitted':
                reason = 'spark_image_submit_unconfirmed'
            return _spark_pending(record, path, reason=reason)
    elif submit:
        options = {'count': series['count']} if series else {}
        if 'sparkSeed' in record:
            options['seed'] = record['sparkSeed']
        if len(inputs) > 1:
            options['additional_references'] = inputs[1:]
        try:
            state = spark.submit(record['sparkHost'], task_id, req['mode'], req['prompt'],
                                 inputs[0] if inputs else None, **options)
        except OSError as error:
            if isinstance(error, transport.SparkError) and error.before_dispatch:
                # This ID remains an audit record only. A fresh user action may
                # start a new attempt, but recovery must never submit this one.
                gen.update(status='not_submitted', remoteCalls=0)
                raise OperationError(error.code) from None
            return _spark_pending(record, path, reason='spark_image_submit_unconfirmed')
    else:
        try:
            state = spark.status(record['sparkHost'], task_id)
        except OSError:
            return _spark_pending(record, path, reason='spark_image_status_unavailable')

    if not isinstance(state, dict) or state.get('id') != task_id:
        return _record_unknown(record, path, reason='spark_image_receipt_mismatch')
    status = state.get('status')
    if status == 'missing':
        return _record_unknown(record, path)
    if status == 'submitting':
        if client and resuming_output:
            return _record_unknown(record, path, reason='spark_image_receipt_mismatch')
        return _spark_pending(record, path)
    native = record.get('sparkImageVersion') == 1
    if (state.get('mode') != req['mode'] or
            ((native or 'size' in state) and state.get('size') != gen['size']) or
            (('samplingSize' in state or native and (status == 'succeeded' or state.get('outputs')))
             and state.get('samplingSize') != gen['size']) or
            not _seed_matches(state, 'seed', record.get('sparkSeed', ...)) or
            state.get('promptSha256') != hashlib.sha256(req['prompt'].encode()).hexdigest() or
            state.get('referenceSha256') != record['sparkReferenceSha256'] or
            state.get('additionalReferenceSha256', []) != record.get('sparkAdditionalReferenceSha256', [])):
        return _record_unknown(record, path, reason='spark_image_receipt_mismatch')
    if client and status == 'cancelled':
        gen['status'] = 'cancelled'
        raise OperationError('media_cancelled')
    if status not in ('queued', 'running', 'succeeded', 'failed'):
        return _record_unknown(record, path, reason='invalid_spark_image_receipt')
    sampling = state.get('samplingSize')
    if series:
        state = _series_output(state, series)
        if state is None:
            return _record_unknown(record, path, reason='spark_image_receipt_mismatch')
        status = state['status']
    elif 'count' in state or 'outputs' in state:
        return _record_unknown(record, path, reason='spark_image_receipt_mismatch')
    if client and resuming_output and status != 'succeeded':
        return _record_unknown(record, path, reason='spark_image_receipt_mismatch')
    gen['status'] = status
    if client and status == 'running' and state.get('phase') == 'manual_check':
        return _record_unknown(record, path, reason='spark_image_submit_unconfirmed')
    if status in ('queued', 'running'):
        return _spark_pending(record, path)
    if status == 'failed':
        reason = state.get('reason')
        if reason not in ('spark_image_gpu_reserved', 'spark_image_deployment_unavailable',
                          'spark_image_memory_pressure', 'spark_image_worker_interrupted',
                          'spark_image_worker_start_failed', 'spark_image_output_publish_failed'):
            reason = 'spark_image_generation_failed'
        raise OperationError(reason)
    if not isinstance(state.get('sha256'), str) or not re.fullmatch(r'[0-9a-f]{64}', state['sha256']):
        raise OperationError('invalid_spark_image_receipt')
    if native:
        gen['samplingSize'] = sampling

    expected = state.get('bytes')
    if type(expected) is not int or not 0 < expected <= MAX_INPUT_BYTES:
        raise OperationError('invalid_generated_image')
    if client:
        output = {'bytes': expected, 'sha256': state['sha256']}
        if 'sparkDownload' in record and record['sparkDownload'] != output:
            return _record_unknown(record, path, reason='spark_image_receipt_mismatch')
        client.image_output = output
    raw_path = path.parent / 'provider.png'
    staging = path.parent / 'spark-download.tmp'
    keep_partial = False
    try:
        if not raw_path.exists():
            try:
                if client:
                    # Pin the verified slot before the first byte. Even a
                    # killed process may only continue this exact output.
                    if 'sparkDownload' not in record:
                        record['sparkDownload'] = output
                        record.pop('error', None)
                        atomic_json(path, {**record, 'status': 'pending',
                                           'generation': {**gen, 'status': 'downloading'}})
                    client.download(task_id, series['index'] if series else 0, staging, expected)
                else:
                    options = {'index': series['index']} if series else {}
                    spark.download(record['sparkHost'], task_id, staging, expected, **options)
            except (KeyboardInterrupt, SystemExit):
                keep_partial = client is not None
                raise
            except OSError as error:
                if client:
                    if not isinstance(error, spark_api.ApiError):
                        raise OperationError('image_generation_io_error') from None
                    if error.code in ('spark_image_output_mismatch', 'image_generation_io_error'):
                        raise OperationError(error.code) from None
                    keep_partial = True
                gen['status'] = 'downloading'
                reason = error.code if keep_partial else 'spark_image_download_pending'
                return _spark_pending(record, path, reason=reason)
            if staging.stat().st_size != expected or sha(staging) != state['sha256']:
                raise OperationError('spark_image_output_mismatch')
            staging.replace(raw_path)
            fsync_directory(path.parent)
    finally:
        if not keep_partial:
            staging.unlink(missing_ok=True)
    if raw_path.is_symlink() or raw_path.stat().st_size != expected or sha(raw_path) != state['sha256']:
        raise OperationError('spark_image_output_mismatch')
    media = export._decode(raw_path.read_bytes(), suffix='.png', pixel_budget=2048 ** 2)
    info = media.metadata
    if info['frames'] != 1 or (info['width'], info['height']) != spark.NATIVE_SIZES[gen['size']]:
        raise OperationError('invalid_generated_image')
    # A valid PNG can still be an empty render. Report this separately from
    # semantic review: a flat colour can be legitimate for other image jobs.
    if req['mode'] in ('edit', 'reference'):
        extrema = media.images[0].getextrema()
        empty = extrema[3][1] < 4 or all(hi - lo <= 2 for lo, hi in extrema)
        gen['frameIntegrity'] = 'empty' if empty else 'nonuniform'
    gen.update(status='succeeded', sourceArtifact={**info, 'path': str(raw_path)})
    record.pop('error', None)
    record.update(status='running', stage='receiving')
    atomic_json(path, record)
    if hook:
        hook('after_response')


def _decode(body, client, *, static_image=False):
    data = body.get('data')
    if not isinstance(data, list) or len(data) != 1 or not isinstance(data[0], dict):
        raise OperationError('invalid_generated_image')
    if 'url' in data[0]:
        try:
            raw = client.download_image(data[0]['url'], max_bytes=MAX_INPUT_BYTES)
        except ark.ProviderError as error:
            raise OperationError(error.reason, {'category': 'download', 'httpStatus': error.status_code}) from None
    else:
        encoded = data[0].get('b64_json')
        if not isinstance(encoded, str) or len(encoded) > (MAX_INPUT_BYTES + 2) // 3 * 4:
            raise OperationError('invalid_generated_image')
        try:
            raw = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            raise OperationError('invalid_generated_image') from None
        if len(raw) > MAX_INPUT_BYTES:
            raise OperationError('invalid_generated_image')
    if static_image and (not isinstance(raw, bytes) or len(raw) > MAX_INPUT_BYTES):
        raise OperationError('invalid_generated_image')
    meta = export._decode(raw, suffix=None if static_image else '.png', pixel_budget=MAX_PIXELS).metadata
    if (meta['frames'] != 1 or meta['format'] not in ('png', 'jpeg')
            or not static_image and meta['width'] * meta['height'] < MIN_PIXELS):
        raise OperationError('invalid_generated_image')
    return raw, meta


def _record_unknown(record, path, *, reason='generation_completion_unknown'):
    record.update(status='unknown', stage='unknown', error={'code': reason})
    record['generation']['status'] = 'unknown'
    atomic_json(path, record)
    return result_for(record)


def _resume_spark_receipt(record):
    """An explicit recovery may query a previously missing job, or re-publish
    a verified local result. It can never enter the initial submission stage.
    """
    gen = record['generation']
    if (gen.get('provider') != 'spark' or not (record.get('sparkHost') or record.get('sparkApi')) or
            not re.fullmatch(r'h3-image-[0-9a-f]{32}', str(gen.get('taskId')))):
        return False
    if record['status'] == 'unknown' or (record['status'] == 'failed' and
                                         gen.get('status') == 'succeeded' and not gen.get('sourceArtifact')):
        # The provider finished but a transfer, checksum or local write failed
        # before the source was accepted. Re-check that job, never submit again.
        record['stage'] = 'awaiting_provider'
    elif record['status'] == 'failed' and gen.get('status') == 'succeeded' and gen.get('sourceArtifact'):
        # The failed local export keeps its immutable receipt. A fresh export
        # rechecks the same parent identity, source digest and no-clobber rule.
        record['publishAttempt'] = record.get('publishAttempt', 1) + 1
        record['stage'] = 'receiving'
    else:
        return False
    record.pop('error', None)
    record.pop('finishedAt', None)
    record['status'] = 'running'
    return True


def _receive(record, path, credential, client_factory, hook, cancel_check):
    payload = _payload(record)
    if cancel_check and cancel_check():
        raise OperationError('media_cancelled')
    gen = record['generation']
    # Any interrupted replay beyond this durable boundary reuses the result or
    # reports an unknown outcome. It never issues another synchronous paid POST.
    record['stage'] = 'submitting'
    gen.update(status='submitting', remoteCalls=1, credentialScope=credential.scope)
    atomic_json(path, record)
    with closing(client_factory(credential)) as client:
        try:
            if hook:
                hook('after_reserve')
            response = client.create_image(payload)
        except ark.ProviderError as error:
            gen.update(requestId=error.request_id, httpStatus=error.status_code, errorCode=error.error_code,
                       category=error.category, reason=error.reason)
            if error.response_metadata:
                gen['responseMetadata'] = error.response_metadata
            if error.outcome_unknown:
                return _record_unknown(record, path)
            gen['status'] = 'rejected'
            raise OperationError(error.reason, {'category': error.category, 'providerCode': error.error_code})
        except Exception:
            return _record_unknown(record, path)
        gen.update(requestId=ark.request_id({'x-request-id': response.request_id}, credential.secret),
                   httpStatus=response.status_code, status='responded')
        usage = response.body.get('usage')
        gen['usage'] = ({k: v for k, v in usage.items() if k in
                        ('input_tokens','output_tokens','completion_tokens','total_tokens','generated_images')
                        and type(v) is int and v >= 0} if isinstance(usage, dict) else None)
        # Persist what the model acknowledged before fetching its ephemeral URL.
        record['stage'] = 'response_received'
        atomic_json(path, record)
        static = record.get('staticImage', False)
        raw, info = _decode(response.body, client, static_image=static)
    raw_path = path.parent / ('provider.jpg' if info['format'] == 'jpeg' else 'provider.png')
    gen['sourceArtifact'] = {**info, 'path': str(raw_path)}
    # Retain a real (but incorrectly sized) reply for review. Never publish or
    # resubmit it, even if another process restarts while writing the source.
    mismatch = static and (info['width'], info['height']) != _static_size(record['request'])
    if not mismatch:
        gen['status'] = 'succeeded'
        record['stage'] = 'receiving'
    atomic_json(path, record)
    with raw_path.open('xb') as out:
        out.write(raw)
        out.flush()
        os.fsync(out.fileno())
    fsync_directory(path.parent)
    if mismatch:
        raise OperationError('seedream_image_size_mismatch')
    if hook:
        hook('after_response')


def run_image(arguments, *, base_dir, state_dir, operation_id, binding=None, cancel_check=None,
              hook=None, client_factory=None, expected_reference_hashes=None, recover_only=False,
              spark_edit_frame=False, spark_series=None, spark_seed=..., static_image=False,
              spark_reference=False, spark_white=False):
    if not isinstance(operation_id, str) or not _OPERATION_ID.fullmatch(operation_id):
        raise OperationError('invalid_operation_id')
    workspace = Path(base_dir).resolve(strict=True)
    req = _request(arguments, workspace, spark_edit_frame=spark_edit_frame,
                   spark_reference=spark_reference, spark_white=spark_white)
    trusted_static = spark_reference or spark_white
    expected = _expected_hashes(expected_reference_hashes, req['references'], workspace)
    binding = binding or {}
    if (not isinstance(binding, dict) or set(binding) - {'projectId','requestId','taskId','runId'} or
            any(not isinstance(v, str) or len(v) > 200 for v in binding.values())):
        raise OperationError('invalid_host_binding')
    # Framing is a workbench-only instruction. Keep public arguments replayable
    # and the original fingerprint intact for all pre-existing operations.
    signature = [req, str(workspace), binding]
    if static_image is not False:
        if (static_image is not True or req['provider'] != 'ark' or spark_edit_frame is not False
                or not binding.get('projectId') or not binding.get('requestId')
                or set(req['references']) != set(expected)):
            raise OperationError('invalid_host_context')
        if arguments.get('size') != req['size']:
            raise OperationError('unsupported_seedream_size')
        _static_size(req)
        signature.append({'staticImage': True})
    if spark_edit_frame is not False:
        if (spark_edit_frame is not True or req['provider'] != 'spark' or req['mode'] not in ('edit', 'reference')
                or arguments.get('size') not in spark.NATIVE_SIZES or 'width' not in req):
            raise OperationError('invalid_host_context')
        if (trusted_static or len(req['references']) > 1) and (set(binding) != {'projectId', 'requestId'} or
                not all(binding.values()) or set(req['references']) != set(expected)):
            raise OperationError('invalid_host_context')
        signature.append({'sparkEditFrame': True})
    if trusted_static:
        if spark_series is not None or not spark.valid_seed(spark_seed):
            raise OperationError('invalid_host_context')
        signature.append({'sparkReference' if spark_reference else 'sparkWhite': True})
    series_fields = {}
    if spark_series is not None:
        if not spark_edit_frame:
            raise OperationError('invalid_host_context')
        series_fields = _series_fields(spark_series, operation_id, binding)
        signature.append({'sparkSeries': spark_series})
    if spark_seed is not ...:
        if not spark_edit_frame or not spark.valid_seed(spark_seed):
            raise OperationError('invalid_host_context')
        signature.append({'sparkSeed': spark_seed})
    # Older single-image receipts have no seed. Older series used 42 + index.
    output_seed = spark_seed
    if spark_series:
        output_seed = (_FIRST_SEED if spark_seed is ... else spark_seed) + spark_series['index']
    following = series_fields.get('seriesIndex', 0) > 0
    fingerprint = hashlib.sha256(json.dumps(signature, sort_keys=True).encode()).hexdigest()
    root = Path(state_dir).absolute()
    if root.is_symlink():
        raise OperationError('invalid_state_directory')
    if recover_only:
        if not root.is_dir():
            raise OperationError('image_operation_state_missing')
    else:
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
    root = root.resolve(strict=True)
    directory = root / operation_id
    if directory.is_symlink():
        raise OperationError('invalid_operation_directory')
    if recover_only and not following:
        if not directory.is_dir():
            raise OperationError('image_operation_state_missing')
        created = False
    else:
        try:
            directory.mkdir(mode=0o700)
            fsync_directory(root)
            created = True
        except FileExistsError:
            created = False
    path = directory / 'operation.json'
    with (directory / '.lock').open('a+b') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise OperationError('operation_in_progress') from error
        if created:
            record = dict(schemaVersion=1, operationId=operation_id, tool='image_generate', status='running',
                          stage='created', createdAt=time.time(), binding=binding, fingerprint=fingerprint,
                          request=req, expectedReferenceHashes=expected, runtime=_runtime(req['provider']),
                          visualReview={'status':'not_checked'},
                          generation={'provider':req['provider'],'model':req['model'],'mode':req['mode'],
                                      'size':req.get('size'),'status':'not_submitted','remoteCalls':0})
            if static_image:
                record['staticImage'] = True
            if spark_edit_frame:
                record['sparkEditFrame'] = True
            if spark_reference:
                record['sparkReference'] = True
            if spark_white:
                record['sparkWhite'] = True
            if spark_series:
                record['sparkSeries'] = spark_series
                record['generation'].update(series_fields)
            if spark_seed is not ...:
                record['sparkSeed'] = spark_seed
            if output_seed is not ...:
                record['generation']['seed'] = output_seed
            atomic_json(path, record)
        else:
            if path.is_symlink() or not path.is_file():
                raise OperationError('image_operation_state_missing')
            record = json.loads(path.read_text())
            if (record.get('tool') != 'image_generate' or record.get('fingerprint') != fingerprint
                    or record.get('staticImage', False) is not static_image
                    or ((static_image or trusted_static) and (record.get('request') != req or record.get('binding') != binding
                        or any(record['generation'].get(k) != req[k] for k in ('provider', 'model', 'size', 'mode'))))
                    or record.get('sparkReference', False) is not spark_reference
                    or record.get('sparkWhite', False) is not spark_white
                    or (trusted_static and ('sparkHost' in record or
                        ('taskId' in record['generation'] and 'sparkImageVersion' not in record)))
                    or ('sparkApi' in record and record.get('request') != req)
                    or ('sparkImageVersion' in record and
                        (type(record['sparkImageVersion']) is not int or record['sparkImageVersion'] != 1
                         or 'sparkApi' not in record or 'sparkHost' in record
                         or record['generation'].get('transport') != 'api'
                         or not spark.matches_canvas(req, record['generation'].get('size'))))
                    or record.get('sparkEditFrame', False) is not spark_edit_frame
                    or record.get('sparkSeries') != spark_series
                    or not _seed_matches(record, 'sparkSeed', spark_seed)
                    or not _seed_matches(record['generation'], 'seed', output_seed)
                    or any(record['generation'].get(k) != v for k, v in series_fields.items())
                    or record.get('expectedReferenceHashes', {}) != expected):
                raise OperationError('operation_id_conflict')
            if record['status'] == 'completed':
                target = _project_path(req['outputPath'], workspace, root)
                if identity(target.parent) != record['parentIdentity']:
                    raise OperationError('target_parent_changed')
                verify_artifact(record['artifact'])
                return result_for(record)
            if record['status'] in ('failed','cancelled','unknown') and not (
                    recover_only and req['provider'] == 'spark' and _resume_spark_receipt(record)):
                return result_for(record)
            if recover_only and not following and record['stage'] in ('created', 'prepared'):
                raise OperationError('image_recovery_not_submitted')
        try:
            if record['stage'] == 'created':
                _prepare(record, directory, workspace, root)
                atomic_json(path, record)
            if record['stage'] in ('submitting_spark', 'awaiting_provider'):
                pending = _spark_step(record, path, submit=False, hook=hook, cancel_check=cancel_check)
                if pending:
                    return pending
            if record['stage'] == 'submitting':
                return _record_unknown(record, path)
            if record['stage'] == 'response_received':
                raise OperationError('generated_image_delivery_interrupted')
            if record['stage'] == 'prepared':
                if following or recover_only:
                    raise OperationError('image_recovery_not_submitted')
                if record['runtime'] != _runtime(req['provider']):
                    raise OperationError('media_runtime_changed')
                if cancel_check and cancel_check():
                    raise OperationError('media_cancelled')
                target = _project_path(req['outputPath'], workspace, root)
                if target.exists() or identity(target.parent) != record['parentIdentity']:
                    raise OperationError('target_changed')
                if req['provider'] == 'spark':
                    terminal = _spark_step(record, path, submit=True, hook=hook, cancel_check=cancel_check)
                else:
                    credential = ark.resolve_credential(repo_root=ROOT)
                    if credential is None:
                        raise OperationError('image_credential_missing')
                    terminal = _receive(record, path, credential, client_factory or ark.ArkClient, hook, cancel_check)
                if terminal:
                    return terminal
            if record['stage'] not in ('receiving','delivering'):
                raise OperationError('image_operation_state_invalid')
            source = record['generation']['sourceArtifact']
            verify_artifact(source)
            target = _project_path(req['outputPath'], workspace, root)
            if identity(target.parent) != record['parentIdentity']:
                raise OperationError('target_parent_changed')
            record['stage'] = 'delivering'
            atomic_json(path, record)
            spec = {'action':'convert_image','sourcePath':source['path'],'outputPath':str(target)}
            if static_image:
                info = export.inspect_media(source['path'])
                if ((info['width'], info['height']) != _static_size(req) or
                        info['format'] not in ('png', 'jpeg') or info['frames'] != 1 or
                        any(info[k] != source.get(k) for k in ('width','height','format','sha256'))):
                    raise OperationError('seedream_image_size_mismatch')
            if req['provider'] == 'spark':
                gen = record['generation']
                spark.require_delivery_size(req, gen['size'])
                if ((source['width'], source['height']) != spark.NATIVE_SIZES[gen['size']] or
                        ('sparkImageVersion' in record and gen.get('samplingSize') != gen['size'])):
                    raise OperationError('spark_image_receipt_mismatch')
            if 'width' in req:
                spec.update(action='resize', width=req['width'], height=req['height'])
            if req['outputFormat'] == 'jpeg':
                spec['background'] = '#FFFFFF'
            publish = 'publish' if 'publishAttempt' not in record else 'publish-' + str(record['publishAttempt'])
            child = run_export(spec, base_dir=workspace, state_dir=directory/'local', operation_id=publish,
                               binding=binding, cancel_check=cancel_check, hook=hook,
                               expected_parent_identity=record['parentIdentity'],
                               expected_reference_hashes={source['path']: source['sha256']}
                               if static_image or trusted_static or 'publishAttempt' in record else None)
            for name in ('status','artifact','fileValidation','animationValidation','error'):
                if name in child:
                    record[name] = child[name]
            record.update(stage=child['stage'], finishedAt=time.time())
            try:
                atomic_json(path, record)
            except OSError:
                if child['status'] == 'completed':
                    return {**result_for(record), 'bookkeepingPending': True}
                raise
            return result_for(record)
        except (OSError, ContractError, export.MediaExportError, ark.ConfigurationError) as error:
            # A local read error says nothing about the remote batch. Keep the
            # last durable journal for read-only recovery, not a fresh retry.
            if (following and record['stage'] == 'created') or (
                    spark_series and record['generation']['status'] not in ('not_submitted', 'failed', 'succeeded')):
                raise
            if record['stage'] == 'submitting' and record['generation']['status'] == 'submitting':
                return _record_unknown(record, path)
            code = getattr(error, 'code', 'image_generation_io_error')
            if isinstance(error, ark.ConfigurationError):
                code = 'image_credential_invalid'
            record.update(status='cancelled' if code == 'media_cancelled' else 'failed',
                          error={'code':code,'details':getattr(error,'details',{})}, finishedAt=time.time())
            atomic_json(path, record)
            return result_for(record)
