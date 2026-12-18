"""Run one offline unittest group and report actual skips, including class setup."""
from importlib.metadata import PackageNotFoundError, version
import json
from pathlib import Path
import sys
import unittest


ROOT = Path(__file__).resolve().parents[1]
IMAGE = 'tools/image/tests'
SDK = 'test_probe.LockedSDKContractTests'


class ImageTests(unittest.TestLoader):
    """Run the SDK class separately under its own interpreter, never twice."""

    def loadTestsFromTestCase(self, case):
        if f'{case.__module__}.{case.__qualname__}' == SDK:
            return self.suiteClass()
        return super().loadTestsFromTestCase(case)


def check_legacy_runtime():
    lock = ROOT / 'tools/image/requirements-openai-legacy.lock.txt'
    if sys.version_info[:2] != (3, 11):
        raise SystemExit('Legacy SDK tests require Python 3.11')
    for line in lock.read_text(encoding='utf-8').splitlines():
        pin = line.partition('#')[0].strip()
        if not pin:
            continue
        package, expected = pin.split('==')
        try:
            installed = version(package)
        except PackageNotFoundError:
            installed = 'missing'
        if installed != expected:
            raise SystemExit(f'Legacy SDK requires {pin}, found {installed}. See {lock.name}.')


def run(group, report):
    if group == 'legacy-sdk':
        check_legacy_runtime()
        sys.path.insert(0, str(ROOT / IMAGE))
        tests = unittest.defaultTestLoader.loadTestsFromName(SDK)
    else:
        path = ROOT / group
        loader = ImageTests() if group == IMAGE else unittest.TestLoader()
        tests = (loader.discover(str(path.parent), pattern=path.name) if path.suffix == '.py'
                 else loader.discover(str(path)))
    if not tests.countTestCases():
        raise SystemExit(f'No tests discovered in {group}')
    result = unittest.TextTestRunner(verbosity=2).run(tests)
    with Path(report).open('w', encoding='utf-8') as stream:
        for case, reason in result.skipped:
            print(json.dumps({'test': case.id(), 'reason': reason}), file=stream)
    return 0 if result.wasSuccessful() else 1


if __name__ == '__main__':
    # Running a script by filename places scripts/ on sys.path, not the checkout.
    sys.path.insert(0, str(ROOT))
    sys.exit(run(*sys.argv[1:]))
