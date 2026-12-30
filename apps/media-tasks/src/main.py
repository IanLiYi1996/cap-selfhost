"""Entry point for the on-demand media ECS task."""

from __future__ import annotations

import os

import boto3


def require(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise SystemExit(f"{name} is required")
    return value


def run_keyframes(bucket: str, input_key: str, output_key: str) -> None:
    from src.keyframes import run

    index = run(
        boto3.client("s3"),
        bucket,
        input_key,
        output_key,
        require("FRAMES_PREFIX"),
    )
    keyframes = sum(1 for frame in index["frames"] if frame["keyframe"])
    print(
        f"wrote {len(index['frames'])} frames ({keyframes} keyframes) "
        f"for {index['durationSeconds']:.0f}s to s3://{bucket}/{output_key}"
    )


def run_render_pages(bucket: str, input_key: str, output_key: str) -> None:
    from src.render_pages import run

    index = run(
        boto3.client("s3"),
        bucket,
        input_key,
        output_key,
        require("PAGES_PREFIX"),
    )
    print(
        f"rendered {len(index['pages'])} of {index['pageCount']} pages "
        f"to s3://{bucket}/{output_key}"
    )


def run_speaker_embeddings(bucket: str, input_key: str, output_key: str) -> None:
    from src import voices

    count = voices.run(boto3.client("s3"), bucket, input_key, output_key, voices.load_embedder())
    print(f"embedded {count} voices")


def main() -> None:
    bucket = require("INPUT_BUCKET")
    input_key = require("INPUT_KEY")
    output_key = require("OUTPUT_KEY")
    mode = os.environ.get("TASK_MODE")
    if mode == "keyframes":
        run_keyframes(bucket, input_key, output_key)
        return
    if mode == "render-pages":
        run_render_pages(bucket, input_key, output_key)
        return
    if mode == "speaker-embeddings":
        run_speaker_embeddings(bucket, input_key, output_key)
        return
    raise SystemExit("TASK_MODE must be keyframes, render-pages or speaker-embeddings")


if __name__ == "__main__":
    main()
