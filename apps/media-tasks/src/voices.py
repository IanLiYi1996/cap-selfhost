"""One average voice per transcript label, for recognising people later.

The result is as sensitive as a fingerprint: it goes to a short-lived object
that the web app deletes, and never to the log.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from itertools import combinations

import numpy as np

MODEL_PATH = os.environ.get("SPEAKER_MODEL_PATH", "/models/wespeaker_en_voxceleb_resnet152_LM.onnx")
SAMPLE_RATE = 16000
WINDOW_SECONDS = 3
MIN_WINDOWS = 4
MAX_WINDOWS = 40
MAX_UPLOAD_SECONDS = 600
SILENCE = 1e-4
# Quieter than this share of the loud parts is a pause, not speech.
PAUSE_LEVEL = 0.1

Embed = Callable[[np.ndarray], np.ndarray]


def load_embedder() -> Embed:
    import sherpa_onnx

    config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=MODEL_PATH, num_threads=1)
    extractors = threading.local()

    def embed(samples: np.ndarray) -> np.ndarray:
        if not hasattr(extractors, "own"):
            extractors.own = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        stream = extractors.own.create_stream()
        stream.accept_waveform(SAMPLE_RATE, samples)
        stream.input_finished()
        return np.array(extractors.own.compute(stream))

    return embed


def average(vectors: list[np.ndarray]) -> list[float]:
    mean = np.mean([vector / np.linalg.norm(vector) for vector in vectors], axis=0)
    return [round(float(value), 6) for value in mean / np.linalg.norm(mean)]


def likeness(vectors: list[np.ndarray]) -> float:
    """How alike the two most different halves of the windows sound.

    One person stays alike however the windows are divided; two people fall
    apart. On meetings one person reached 0.53 and up, two people under 0.5
    in nearly every case, even with a fifth of the speech from the second.
    """
    unit = np.array([vector / np.linalg.norm(vector) for vector in vectors])
    best, alike = -np.inf, 1.0
    for pair in combinations(range(len(unit)), 2):
        centers = unit[list(pair)]
        for _ in range(8):
            nearest = (unit @ centers.T).argmax(axis=1)
            if nearest.min() == nearest.max():
                break
            centers = np.array([unit[nearest == side].mean(axis=0) for side in (0, 1)])
            centers /= np.linalg.norm(centers, axis=1, keepdims=True)
        else:
            fit = float((unit * centers[nearest]).sum())
            if fit > best:
                best, alike = fit, float(centers[0] @ centers[1])
    return round(alike, 4)


def spoken_starts(audio: np.ndarray) -> list[float]:
    """Windows with speech in a recording that has no transcript."""
    length = WINDOW_SECONDS * SAMPLE_RATE
    levels = [float(np.sqrt(np.mean(np.square(audio[i : i + length])))) for i in range(0, len(audio) - length + 1, length)]
    if not levels:
        return []
    floor = max(SILENCE, PAUSE_LEVEL * float(np.percentile(levels, 90)))
    starts = [i * WINDOW_SECONDS for i, level in enumerate(levels) if level > floor]
    if len(starts) <= MAX_WINDOWS:
        return starts
    return [starts[i] for i in np.linspace(0, len(starts) - 1, MAX_WINDOWS).round().astype(int)]


def decode(source: str, target: str, seconds: int | None = None) -> np.ndarray:
    limit = [] if seconds is None else ["-t", str(seconds)]
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", source, *limit, "-vn", "-ac", "1"]
        + ["-ar", str(SAMPLE_RATE), "-f", "f32le", target],
        check=True,
        capture_output=True,
    )
    return np.memmap(target, dtype=np.float32, mode="r")


def answer(s3, bucket: str, output_key: str, result: dict) -> None:
    s3.put_object(
        Bucket=bucket,
        Key=output_key,
        Body=json.dumps(result).encode("utf-8"),
        ContentType="application/json",
    )


def run(s3, bucket: str, input_key: str, output_key: str, embed: Embed) -> int:
    request = json.loads(s3.get_object(Bucket=bucket, Key=input_key)["Body"].read())
    with tempfile.TemporaryDirectory() as workdir:
        source = os.path.join(workdir, "source")
        s3.download_file(bucket, request["source"], source)
        try:
            # A small upload can hold hours of silence.
            uploaded = None in request["windows"].values()
            audio = decode(source, os.path.join(workdir, "audio.f32"), MAX_UPLOAD_SECONDS if uploaded else None)
        except (subprocess.CalledProcessError, ValueError):
            answer(s3, bucket, output_key, {"voices": {}, "likeness": {}, "unreadable": True})
            return 0

        length = WINDOW_SECONDS * SAMPLE_RATE
        windows = []
        for label, starts in request["windows"].items():
            for start in spoken_starts(audio) if starts is None else starts:
                samples = np.array(audio[int(start * SAMPLE_RATE) :][:length])
                if len(samples) == length and np.abs(samples).max() > SILENCE:
                    windows.append((label, samples))

        with ThreadPoolExecutor(max_workers=os.cpu_count() or 1) as pool:
            vectors = list(pool.map(lambda window: embed(window[1]), windows))

    heard: dict[str, list[np.ndarray]] = {}
    for (label, _), vector in zip(windows, vectors, strict=True):
        heard.setdefault(label, []).append(vector)
    enough = {label: own for label, own in heard.items() if len(own) >= MIN_WINDOWS}
    voices = {label: average(own) for label, own in enough.items()}
    answer(
        s3,
        bucket,
        output_key,
        {
            "voices": voices,
            "likeness": {label: likeness(own) for label, own in enough.items()},
        },
    )
    return len(voices)
