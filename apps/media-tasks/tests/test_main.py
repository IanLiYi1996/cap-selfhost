import pytest

from src import main


@pytest.fixture(autouse=True)
def task_env(monkeypatch):
    for name in ("INPUT_BUCKET", "INPUT_KEY", "OUTPUT_KEY"):
        monkeypatch.setenv(name, name.lower())
    monkeypatch.delenv("TASK_MODE", raising=False)


@pytest.mark.parametrize("mode", [None, "transcribe"])
def test_refuses_an_unknown_mode(monkeypatch, mode):
    if mode:
        monkeypatch.setenv("TASK_MODE", mode)
    with pytest.raises(SystemExit) as error:
        main.main()
    assert error.value.code == "TASK_MODE must be keyframes, render-pages or speaker-embeddings"


@pytest.mark.parametrize(
    ("mode", "runner"),
    [
        ("keyframes", "run_keyframes"),
        ("render-pages", "run_render_pages"),
        ("speaker-embeddings", "run_speaker_embeddings"),
    ],
)
def test_runs_the_requested_mode(monkeypatch, mode, runner):
    calls = []
    monkeypatch.setenv("TASK_MODE", mode)
    monkeypatch.setattr(main, runner, lambda *args: calls.append(args))
    main.main()
    assert calls == [("input_bucket", "input_key", "output_key")]
