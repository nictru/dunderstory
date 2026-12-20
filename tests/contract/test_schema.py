import json
from pathlib import Path

from jsonschema import Draft7Validator

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = json.loads((ROOT / "contract/v1.schema.json").read_text())


def example(name):
    return json.loads((ROOT / f"fixtures/{name}.json").read_text())


def test_shared_examples():
    Draft7Validator.check_schema(SCHEMA)
    validator = Draft7Validator(SCHEMA)
    for name in ("snapshot", "partial"):
        validator.validate(example(name))
    for kind in ("Fatal", "MapMessage", "HostMessage"):
        validator = Draft7Validator(dict(SCHEMA, **{"$ref": "#/definitions/" + kind}))
        assert all(not validator.is_valid(value) for value in example("invalid"))
        if kind == "Fatal":
            validator.validate(example("fatal"))
        else:
            for msg in example("sequence"):
                from_map = msg["type"] in ("ready", "openSource", "refresh")
                assert validator.is_valid(msg) == (from_map == (kind == "MapMessage"))
