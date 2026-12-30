import io
import json
import subprocess
import threading

import numpy as np
import pytest

from src import main
from src.voices import average, likeness, run

RATE = 16000


class Bucket:
    def __init__(self, recording, request):
        self.recording = recording
        self.objects = {"in.json": json.dumps(request).encode()}

    def get_object(self, Bucket, Key):
        return {"Body": io.BytesIO(self.objects[Key])}

    def download_file(self, bucket, key, path):
        assert key == "source.mp4"
        with open(path, "wb") as file:
            file.write(self.recording)

    def put_object(self, Bucket, Key, Body, ContentType):
        self.objects[Key] = Body


@pytest.fixture(scope="module")
def recording(tmp_path_factory):
    """Ten seconds: a tone, silent from the sixth second to the ninth."""
    path = tmp_path_factory.mktemp("audio") / "recording.mp4"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=440:duration=10",
         "-af", "volume=0:enable='between(t,5.9,9.1)'", "-ar", "48000", str(path)],
        check=True,
    )
    return path.read_bytes()


def voices(recording, windows):
    heard = []

    def embed(samples):
        assert len(samples) == 3 * RATE
        heard.append(float(np.abs(samples).max()))
        return np.array([3.0, 4.0])

    bucket = Bucket(recording, {"source": "source.mp4", "windows": windows})
    count = run(bucket, "bucket", "in.json", "out.json", embed)
    result = json.loads(bucket.objects["out.json"])["voices"]
    assert count == len(result)
    return result, heard


def listen(recording, windows, embed):
    bucket = Bucket(recording, {"source": "source.mp4", "windows": windows})
    run(bucket, "bucket", "in.json", "out.json", embed)
    return json.loads(bucket.objects["out.json"])


def test_averages_normalised_voices():
    assert average([np.array([2.0, 0.0]), np.array([0.0, 5.0])]) == pytest.approx([0.7071, 0.7071], abs=1e-4)


def test_averages_each_label(recording):
    result, heard = voices(recording, {"A": [0, 1, 2, 2.5], "B": [0.5, 1, 1.5, 2]})
    assert result == {"A": pytest.approx([0.6, 0.8]), "B": pytest.approx([0.6, 0.8])}
    assert len(heard) == 8


def test_skips_windows_past_the_end_and_silent_ones(recording):
    result, heard = voices(recording, {"A": [0, 1, 2, 2.5, 6, 9.5, 400]})
    assert list(result) == ["A"]
    assert len(heard) == 4
    assert min(heard) > 0.01


def test_leaves_out_a_label_with_under_four_windows(recording):
    result, _ = voices(recording, {"A": [0, 1, 2, 6], "B": [0, 1, 2, 2.5]})
    assert list(result) == ["B"]


def test_prints_how_many_and_nothing_else(monkeypatch, capsys):
    for name in ("INPUT_BUCKET", "INPUT_KEY", "OUTPUT_KEY"):
        monkeypatch.setenv(name, name.lower())
    monkeypatch.setenv("TASK_MODE", "speaker-embeddings")
    monkeypatch.setattr("src.voices.load_embedder", lambda: None)
    monkeypatch.setattr("src.voices.run", lambda *args: 3)
    monkeypatch.setattr("boto3.client", lambda name: None)
    main.main()
    assert capsys.readouterr().out == "embedded 3 voices\n"


def test_listens_to_a_whole_recording_without_its_pauses(recording):
    heard = []

    def embed(samples):
        heard.append(float(np.abs(samples).max()))
        return np.array([3.0, 4.0])

    answer = listen(recording, {"voice": None}, embed)
    # 0, 3 and 6 to 9 seconds: the last one is silent, so too little is left.
    assert answer["voices"] == {}
    assert len(heard) == 2
    assert min(heard) > 0.01


def test_says_whether_one_person_speaks(recording):
    same = listen(recording, {"A": [0, 1, 2, 2.5]}, lambda _: np.array([3.0, 4.0]))
    assert same["likeness"] == {"A": pytest.approx(1)}
    turn = iter([[1.0, 0.0], [0.0, 1.0]] * 2)
    lock = threading.Lock()

    def other(_):
        with lock:
            return np.array(next(turn))

    mixed = listen(recording, {"A": [0, 1, 2, 2.5]}, other)
    assert mixed["likeness"] == {"A": pytest.approx(0, abs=1e-3)}


def test_finds_a_second_voice_among_many_windows():
    rng = np.random.default_rng(1)
    around = lambda center, count: [np.array(center) + rng.normal(0, 0.15, 3) for _ in range(count)]
    assert likeness(around([1, 0, 0], 12)) > 0.8
    assert likeness(around([1, 0, 0], 10) + around([0, 1, 0], 3)) < 0.3


def test_reads_no_more_than_ten_minutes_of_an_upload(monkeypatch):
    commands = []

    def record(command, **kwargs):
        commands.append((command, kwargs))
        raise subprocess.CalledProcessError(1, command)

    monkeypatch.setattr("src.voices.subprocess.run", record)
    listen(b"x", {"voice": None}, lambda _: np.array([1.0]))
    listen(b"x", {"A": [0, 3, 6, 9]}, lambda _: np.array([1.0]))
    (upload, _), (meeting, _) = commands
    assert upload[upload.index("-t") + 1] == "600"
    assert "-t" not in meeting


def test_answers_at_once_when_it_cannot_read_the_file():
    answer = listen(b"not audio", {"voice": None}, lambda _: np.array([1.0]))
    assert answer == {"voices": {}, "likeness": {}, "unreadable": True}
