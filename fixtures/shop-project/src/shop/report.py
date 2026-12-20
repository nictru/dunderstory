"""A script that must never be imported during analysis."""

from pathlib import Path

Path(__file__).with_name("EXECUTED").touch()


def report() -> None:
    print("Sales")
