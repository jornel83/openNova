"""Funnel and Serve are independent HTTP listeners backed by a temporary queue."""
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import threading
import unittest
from unittest.mock import Mock, patch

import test_access as p5
import test_api as fixtures
import test_invite_codes as codes
import gateway
import install_host as installer
import store

ACTIVATE = '/v1/activate'
TOKEN = codes.TOKEN


class GatewayTests(fixtures.Fixture):
    def setUp(self):
        super().setUp()
        self.auth.update(loginSha256=store.digest(p5.LOGINS[p5.OWNER].encode()),
                         tokens={store.digest(p5.OWNER.encode()): 'owner'})
        self.write_auth()
        self.public = gateway.Gateway(self.root, 0)
        thread = threading.Thread(target=self.public.serve_forever, kwargs=dict(poll_interval=.01), daemon=True)
        thread.start()
        self.addCleanup(self.public.server_close)
        self.addCleanup(self.public.shutdown)
        self.admin(codes.grant())

    def admin(self, body):
        return self.request('/v1/access', 'POST', body, headers={'Tailscale-User-Login': p5.LOGINS[p5.OWNER]})

    def guest(self, path, method='GET', body=None, *, token=TOKEN, status=200, headers=None):
        headers = dict(headers or {})
        if token:
            headers['Authorization'] = 'Bearer ' + token
        if isinstance(body, dict):
            headers['Content-Type'] = 'application/json'
            body = json.dumps(body).encode()
        client = http.client.HTTPConnection('127.0.0.1', self.public.server_port, timeout=5)
        try:
            client.request(method, path, body=body, headers=headers)
            with client.getresponse() as response:
                raw = response.read()
                if status is None:
                    return response.status
                self.assertEqual(response.status, status, raw[:160])
                self.assertEqual(response.getheader('Cache-Control'), 'no-store')
                return json.loads(raw) if response.getheader('Content-Type') == 'application/json' else raw
        finally:
            client.close()

    def activate(self, **kw):
        return self.guest(ACTIVATE, 'POST', codes.body(), token=None, **kw)

    def test_no_administration_private_credentials_or_serve_login_on_public_listener(self):
        headers = {'Tailscale-User-Login': p5.LOGINS[p5.OWNER]}
        self.request(ACTIVATE, 'POST', codes.body(), status=404, headers=headers)
        for path in ('/v1/access', '/v1/access?admin', '/v1/capabilities?request=1', '/v2/private'):
            self.guest(path, token=p5.OWNER, headers=headers, status=404)
        self.guest('/v1/access', 'POST', codes.grant(), token=p5.OWNER, headers=headers, status=404)
        for key in (None, p5.OWNER, codes.CODE, TOKEN):
            self.guest(p5.CAPS, token=key, headers=headers, status=401)
        self.guest(ACTIVATE, 'POST', codes.body(), status=400)
        self.guest(ACTIVATE, 'POST', codes.body(), token=None, headers={'Origin':'https://example.test'}, status=403)
        self.assertEqual(self.activate()['userId'], codes.MEMBER)
        self.activate(status=401)
        self.assertEqual(self.guest(p5.CAPS, headers=headers)['role'], 'guest')
        self.request(p5.CAPS, token=TOKEN, headers=headers, status=401)
        self.guest(p5.ADMIN, status=404)
        self.admin(dict(action='revoke', id=codes.MEMBER, revision=2))
        self.guest(p5.CAPS, status=401)

    def test_one_redeemer_across_concurrent_requests(self):
        def redeem(n):
            return self.guest(ACTIVATE, 'POST', codes.body(token=str(n)*64), token=None, status=None)
        with ThreadPoolExecutor(max_workers=4) as pool:
            self.assertEqual(sorted(pool.map(redeem, range(4))), [200,401,401,401])

    def test_one_full_batch_fits_activation_burst(self):
        self.public.activations.rate = 0
        self.activate()
        for _ in range(gateway.access.MAX_MEMBERS - 1):
            self.activate(status=401)
        self.activate(status=429)

    def test_bounded_activation_and_requests(self):
        headers = {'Content-Type':'application/json'}
        self.guest(ACTIVATE, 'POST', b'x'*1025, token=None, headers=headers, status=413)
        self.guest(ACTIVATE, 'POST', b'{"x":1,"x":2}', token=None, headers=headers, status=400)
        self.public.activations = gateway.Budget(1, 0)
        self.activate()
        self.activate(status=429)
        self.public.requests = gateway.Budget(1, 0)
        self.guest(p5.CAPS)
        self.guest(p5.CAPS, status=429)

    def test_public_three_models_isolation_upload_and_original_receipt(self):
        self.activate()
        caps = self.guest(p5.CAPS)
        self.assertEqual(set(caps['models']), {store.MODEL, store.VEDA_MODEL, store.MUSIC_MODEL})
        image = fixtures.png()
        digest = store.digest(image)
        path = '/v1/uploads/' + digest
        headers = {'X-Part-Sha256':digest, 'X-Total-Bytes':str(len(image))}
        self.assertTrue(self.guest(path+'/parts/0', 'PUT', image, headers=headers)['complete'])
        self.assertTrue(self.guest(path)['complete'])
        spec = fixtures.CREATE | {'mode':'edit', 'references':[digest]}
        first = self.guest(fixtures.URL, 'PUT', spec, status=202)
        self.assertEqual(first, self.guest(fixtures.URL, 'PUT', spec, status=202))
        self.request(fixtures.URL, status=404, headers={'Tailscale-User-Login':p5.LOGINS[p5.OWNER]})
        self.guest(p5.VIDEO_URL, 'PUT', p5.VIDEO, status=202)
        self.guest('/v1/jobs/music_'+'6'*32, 'PUT', codes.MUSIC, status=202)
        self.assertEqual(self.guest(p5.CAPS)['usage']['daily'], 3)
        self.guest(p5.VIDEO_URL + '/cancel', 'POST')
        with store.database(self.root, write=True) as db:
            seq = store.job_row(db, codes.MEMBER, fixtures.ID)['seq']
            db.execute('INSERT INTO outputs VALUES(?,?,?,?)', (seq, 0, digest, image))
        out = fixtures.URL+'/outputs/0'
        self.assertEqual(self.guest(out, headers={'Range':'bytes=5-13'}, status=206), image[5:14])
        self.admin(dict(action='revokeDevice', id=codes.MEMBER, revision=2, deviceId=p5.device()['id']))
        self.guest(out, status=401)

    def test_public_reference_requires_opt_in_and_charges_only_one_admission(self):
        self.activate()
        raw = fixtures.png(544, 768)
        key = store.digest(raw)
        path = '/v1/uploads/' + key + '/parts/0'
        headers = {'X-Part-Sha256': key, 'X-Total-Bytes': str(len(raw))}
        self.assertTrue(self.guest(path, 'PUT', raw, headers=headers)['complete'])
        spec = dict(fixtures.CREATE, mode='reference', references=[key], size='960x1280')
        policy = dict(version=1, sizes=[spec['size']])
        with patch.dict('os.environ', OPENNOVA_H3_IMAGE_REFERENCE=store.encode(policy)):
            self.assertEqual(self.guest(p5.CAPS)['h3ImageReference'], policy)
            receipt = self.guest(fixtures.URL, 'PUT', spec, status=202)
            self.assertEqual(receipt['mode'], 'reference')
            self.assertEqual(receipt['referenceSha256'], key)
        with patch.dict('os.environ', OPENNOVA_H3_IMAGE_REFERENCE=''):
            self.assertNotIn('h3ImageReference', self.guest(p5.CAPS))
            self.guest(fixtures.URL[:-1] + '2', 'PUT', spec, status=422)
            self.assertEqual(self.guest(fixtures.URL, 'PUT', spec, status=202), receipt)
            self.assertEqual(self.guest(p5.CAPS)['usage']['daily'], 1)

    def test_public_h3_native_and_legacy_views_share_one_quota_and_rollout(self):
        self.activate()
        policy = dict(version=1, create=['864x1536', '2048x2048'], edit=['960x1280'], multi=['864x1536'])
        with patch.dict('os.environ', OPENNOVA_H3_IMAGE=store.encode(policy)):
            caps = self.guest(p5.CAPS)
            self.assertEqual(caps['h3ImageNative'], policy)
            self.assertEqual(caps['h3Image'], dict(version=1, create=['2048x2048'], edit=[], multi=['864x1536']))
            self.guest(fixtures.URL, 'PUT', dict(fixtures.CREATE, size='960x1280'), status=422)
            request = dict(fixtures.CREATE, size='864x1536')
            receipt = self.guest(fixtures.URL, 'PUT', request, status=202)
        with patch.dict('os.environ', OPENNOVA_H3_IMAGE=''):
            self.assertEqual(self.guest(fixtures.URL, 'PUT', request, status=202), receipt)
            self.assertEqual(self.guest(p5.CAPS)['usage']['daily'], 1)


class GatewayDeployment(unittest.TestCase):
    def test_slow_download_budget_is_exclusive_to_verified_output_and_bounded(self):
        handler = object.__new__(gateway.GuestHandler)
        handler.connection = Mock()
        with patch.object(gateway.api.Handler, 'begin'), patch.object(gateway.api.Handler, 'check_stream'), \
                patch.object(gateway.time, 'monotonic', return_value=100) as now:
            handler.begin(401, 16, 'application/json')
            handler.begin(200, 16, 'application/json')
            handler.connection.settimeout.assert_not_called()
            handler.begin(206, store.PART, 'image/png', **{'X-Content-Sha256':'0'*64})
            handler.connection.settimeout.assert_called_once_with(120)
            now.return_value = 980
            handler.check_stream(None, None)
            handler.connection.settimeout.assert_called_with(20)
            now.return_value = 1001
            with self.assertRaises(TimeoutError):
                handler.check_stream(None, None)

    def test_failed_cli_after_enabling_only_removes_own_new_route(self):
        name = 'spark.test.ts.net'
        key = name + ':8443'
        before = {'TCP':{'9443':{'HTTPS':True}},
                  'Web':{name+':9443':{'Handlers':{'/':{'Proxy':installer.TARGET}}}}}
        after = {'TCP':before['TCP'] | {'8443':{'HTTPS':True}},'AllowFunnel':{key:True},
                 'Web':before['Web'] | {key:{'Handlers':{'/':{'Proxy':installer.GATEWAY}}}}}
        responses = [json.dumps({'Self':{'DNSName':name}}),json.dumps(before),
                     TimeoutError(),json.dumps(after),'']
        with patch.object(installer,'gateway_check'), patch.object(installer,'run',side_effect=responses) as run:
            with self.assertRaises(TimeoutError):
                installer.configure_funnel(dict(endpoint='https://'+name+':9443',funnel=True,files={}))
            self.assertEqual(run.call_args.args, ('tailscale','funnel','--bg','--https=8443','off'))

    def test_only_our_exact_route_can_be_toggled_and_other_services_survive(self):
        name = 'box.network.ts.net'
        self.assertFalse(installer.gateway_state({}, name))
        key = name + ':8443'
        config = dict(TCP={'443':{'HTTPS':True},'8443':{'HTTPS':True}},
                      Web={key:{'Handlers':{'/':{'Proxy':installer.GATEWAY}}}},
                      AllowFunnel={key:True, name+':443':True})
        self.assertTrue(installer.gateway_state(config, name))
        for override in (dict(TCP={}),dict(AllowFunnel={}),dict(Web={}),
                         dict(Web={key:{'Handlers':{'/':{'Proxy':installer.TARGET}}}})):
            with self.assertRaises(RuntimeError):
                installer.gateway_state(config | override, name)
        other = dict(TCP={'443':{'HTTPS':True}}, AllowFunnel={name+':443':True})
        with patch.object(installer,'run',side_effect=[json.dumps({'Self':{'DNSName':name}}),
                          json.dumps(config),'',json.dumps(other)]) as run:
            installer.configure_funnel(dict(endpoint='https://'+name+':9443',funnel=False))
            self.assertEqual(run.call_args_list[2].args, ('tailscale','funnel','--bg','--https=8443','off'))
