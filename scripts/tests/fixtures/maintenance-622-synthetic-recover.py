"""Non-root fixture recovery entry point for the production operator core."""
import importlib.util
import os
import pathlib
import sys

script = pathlib.Path(__file__).resolve().parents[2] / 'maintenance-622-recover.py'
spec = importlib.util.spec_from_file_location('recover622_synthetic', script)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
def validate_fixture(root):
    prefix = str(pathlib.Path('/tmp').resolve() / 'getprio-bounded-rollout-test-')
    if not str(root).startswith(prefix):
        raise RuntimeError('synthetic-only root required')

try:
    args = module.parse_args()
    if args.production or os.geteuid() == 0:
        raise RuntimeError('unprivileged synthetic fixture required')
    module.execute(args, synthetic_validator=validate_fixture)
except Exception:
    print('Synthetic recovery stopped; preserve fixture state.', file=sys.stderr)
    sys.exit(1)
