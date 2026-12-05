"""The two bench_common helpers scenarios.py uses, for tests (the real one is in loom-benchmark/scripts)."""


def doc(n):
    return " ".join(f"t{i}" for i in range(n // 4))


def thinking_extra(mode):
    return {}
