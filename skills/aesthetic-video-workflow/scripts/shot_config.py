"""Write a first-frame shot config for the OpenNova video tools to stdout."""
import argparse
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description="准备首帧生成配置，输出可交给 video_validate 或 video_generate。")
    parser.add_argument("--model", choices=("veda",), default="veda", help="使用 MiniMax H3 Veda（本地 Spark）。")
    parser.add_argument("--first-frame", required=True, help="本地 PNG/JPEG 首帧路径。")
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--duration", type=int, default=4, help="镜头时长，单位为整秒，默认 4。MiniMax H3 Veda（本地 Spark）支持 4 至 15 秒。")
    args = parser.parse_args()
    frame = Path(args.first_frame).expanduser()
    if "://" in args.first_frame or frame.suffix.lower() not in (".png", ".jpg", ".jpeg"):
        parser.error("MiniMax H3 Veda（本地 Spark）的首帧需要本地 PNG/JPEG 路径。")
    if not 4 <= args.duration <= 15:
        parser.error("MiniMax H3 Veda（本地 Spark）的镜头时长须为 4 至 15 秒的整数。")
    config = {"model": "minimax-h3-veda", "prompt": args.prompt, "first_frame_path": str(frame.resolve()),
              "duration": args.duration, "ratio": "9:16"}
    print(json.dumps(config, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
