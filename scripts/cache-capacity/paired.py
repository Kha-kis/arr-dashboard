"""Diagnostic only. Alternate images on a single runner, with four fresh volumes."""

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import compare as host  # noqa: E402

BASE = "76e5c9212676d46dc0e40c8d7f8bac0019f17690"


def paired():
    mode, current, opts, arch, revision = host.identity()
    assert mode == "wal" and arch == "amd64" and revision != BASE
    prior, prior_opts = host.built_image("arr-dashboard:reference", BASE, "amd64")
    assert prior != current and prior_opts == opts
    old, new = (prior, BASE), (current, revision)
    for position, (image, source) in enumerate((new, old, old, new), start=1):
        host.emit(mode, position=position, image=image, revision=source)
        host.run(mode, image, opts, arch, source, paired=True, simultaneous=True)
    host.emit(mode, completedPair=True)


if __name__ == "__main__":
    paired()
