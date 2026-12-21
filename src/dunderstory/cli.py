"""Dunderstory's Typer entry point. Rendering and gates consume the shared engine result."""

from __future__ import annotations

import sys
from enum import StrEnum
from importlib.metadata import version
from io import TextIOWrapper
from pathlib import Path
from typing import Annotated

import typer

from .limits import ScanError
from .output import impact_output, render
from .project import Project
from .report import plain
from .repository import GitError

app = typer.Typer(
    name="dunderstory",
    help="Review Python code health, changes, and dependencies without running project code.",
    no_args_is_help=True,
    add_completion=False,
    pretty_exceptions_enable=False,
    context_settings={"help_option_names": ["-h", "--help"]},
)


class Format(StrEnum):
    text = "text"
    json = "json"
    markdown = "markdown"


class Level(StrEnum):
    high = "high"
    elevated = "elevated"


class Kind(StrEnum):
    all = "all"
    call = "call"
    inherit = "inherit"
    use = "use"
    type = "type"
    import_ = "import"


Directory = Annotated[
    Path, typer.Argument(help="Root directory to analyze.", file_okay=False, exists=True, resolve_path=True)
]
Output = Annotated[Format, typer.Option("--format", "-f", help="Output format.")]
File = Annotated[str | None, typer.Option("--file", help="Focus findings on one root-relative Python file.")]
Gate = Annotated[
    Level | None,
    typer.Option(
        "--fail-on", help="Exit 1 for confirmed findings at this level or higher. Incomplete checks exit 2."
    ),
]
Churn = Annotated[
    bool, typer.Option("--churn", help="Include file touches in up to 30 recent relevant Git commits.")
]
Base = Annotated[str | None, typer.Option("--base", help="Compare with a local Git ref or commit ID.")]
MergeBase = Annotated[
    str | None, typer.Option("--merge-base", help="Compare with the common ancestor of this ref and HEAD.")
]


@app.callback(invoke_without_command=True)
def root(
    ctx: typer.Context,
    show_version: Annotated[
        bool, typer.Option("--version", "-v", is_eager=True, help="Print version and exit.")
    ] = False,
) -> None:
    if show_version:
        typer.echo(version("dunderstory"))
        raise typer.Exit()
    if ctx.invoked_subcommand is None:
        typer.echo(ctx.get_help())


def _review(
    command: str,
    directory: Path,
    fmt: Format,
    file: str | None,
    fail: Level | None,
    churn: bool,
    base: str | None = None,
    merge_base: str | None = None,
) -> None:
    if base is not None and merge_base is not None:
        raise typer.BadParameter("Use only one of --base and --merge-base.")
    if any(ref is not None and not ref.strip() for ref in (base, merge_base)):
        raise typer.BadParameter("Specify a Git ref or commit ID.")
    ref = base or merge_base or ("HEAD" if command == "diff" else None)
    try:
        project = Project.open(directory)
        result = project.analyze(with_churn=churn, base=ref, merge_base=merge_base is not None)
        output, status = render(result, command, fmt, file, fail, project.warnings)
    except (GitError, ScanError, ValueError, OSError) as error:
        typer.echo("Dunderstory · " + plain(str(error)), err=True)
        raise typer.Exit(2) from error
    typer.echo(output.rstrip())
    if status == 2:
        typer.echo("Dunderstory could not evaluate the gate completely. Check the evidence gaps.", err=True)
    raise typer.Exit(status)


@app.command()
def health(
    directory: Directory = Path("."),
    format: Output = Format.text,
    file: File = None,
    fail_on: Gate = None,
    churn: Churn = False,
) -> None:
    """Review saved Python files. Findings are advisory by default."""
    _review("health", directory, format, file, fail_on, churn)


@app.command()
def diff(
    directory: Directory = Path("."),
    base: Base = None,
    merge_base: MergeBase = None,
    format: Output = Format.text,
    file: File = None,
    fail_on: Gate = None,
    churn: Churn = False,
) -> None:
    """Compare saved work with Git (default HEAD). Gate only new or worsened findings."""
    _review("diff", directory, format, file, fail_on, churn, base, merge_base)


@app.command()
def report(
    directory: Directory = Path("."),
    base: Base = None,
    merge_base: MergeBase = None,
    format: Output = Format.markdown,
    file: File = None,
    fail_on: Gate = None,
    churn: Churn = False,
) -> None:
    """Write a source-free review, optionally comparing with Git."""
    _review("report", directory, format, file, fail_on, churn, base, merge_base)


@app.command()
def impact(
    symbol: Annotated[str, typer.Argument(help="Qualified name, unique suffix, or symbol ID.")],
    directory: Directory = Path("."),
    format: Output = Format.text,
    depth: Annotated[int, typer.Option(min=1, max=10, help="Maximum number of dependency edges.")] = 2,
    kind: Annotated[Kind, typer.Option(help="Which relationship to follow.")] = Kind.all,
    no_tests: Annotated[bool, typer.Option("--no-tests", help="Exclude test dependents.")] = False,
) -> None:
    """Trace direct and indirect dependents of a symbol."""
    try:
        project = Project.open(directory)
        health = project.analyze()["health"]
        output = impact_output(health, symbol, kind, depth, not no_tests, format, project.warnings)
    except (GitError, ScanError, ValueError, OSError) as error:
        typer.echo("Dunderstory · " + plain(str(error)), err=True)
        raise typer.Exit(2) from error
    typer.echo(output.rstrip())


def main() -> None:
    # Redirected streams can default to a legacy Windows code page. Keep JSON,
    # reports and Unicode source paths readable by the next process.
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, TextIOWrapper):
            stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    app()
