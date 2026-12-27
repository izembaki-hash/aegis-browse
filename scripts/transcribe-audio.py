import argparse
import json
import os
import sys

DARIJA_PROMPT = (
    "Transcribe this WhatsApp voice note faithfully in the exact spoken language/dialect. "
    "The speaker most likely speaks Algerian Darija (الدارجة الجزائرية) mixed with French, "
    "English, or Berber loanwords. Keep Darija words in natural Arabic script as spoken "
    "(do NOT rewrite them into Modern Standard Arabic), and keep French/English words "
    "verbatim in Latin script. Output ONLY the transcript text with no commentary."
)

WHISPER_DARIJA_HINT = (
    "هاد الرسالة بالدارجة الجزائرية، تقدر تكون مخلطة بالعربية والفرونسي: "
    "واش راك، صحا، راني جاي، غدوة إن شاء الله، بزاف، مليح، d'accord, merci, problème."
)


def detect_mime(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    return {
        ".ogg": "audio/ogg",
        ".opus": "audio/ogg",
        ".mp3": "audio/mp3",
        ".wav": "audio/wav",
        ".m4a": "audio/mp4",
        ".webm": "audio/webm",
    }.get(ext, "audio/ogg")


def transcribe_gemini(audio_path: str, model: str) -> dict:
    import time

    api_key = os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")
    if not api_key:
        raise RuntimeError(
            "GEMINI_API_KEY is not set. Set GEMINI_API_KEY (or GOOGLE_API_KEY) for best Darija accuracy, "
            "or run with --engine whisper for offline transcription."
        )
    from google import genai
    from google.genai import types

    with open(audio_path, "rb") as f:
        audio_bytes = f.read()

    client = genai.Client(api_key=api_key)
    candidates = [model]
    for fb in ("gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-3.6-flash"):
        if fb not in candidates:
            candidates.append(fb)

    last_err = None
    for idx, candidate in enumerate(candidates):
        try:
            response = client.models.generate_content(
                model=candidate,
                contents=[
                    types.Part.from_bytes(data=audio_bytes, mime_type=detect_mime(audio_path)),
                    DARIJA_PROMPT,
                ],
            )
            return {
                "ok": True,
                "engine": "gemini",
                "model": candidate,
                "text": (response.text or "").strip(),
            }
        except Exception as exc:
            last_err = exc
            msg = str(exc)
            transient = any(code in msg for code in ("503", "429", "UNAVAILABLE", "RESOURCE_EXHAUSTED"))
            if not transient or idx == len(candidates) - 1:
                raise
            time.sleep(1.5)
    raise last_err


def transcribe_whisper(audio_path: str, model_size: str) -> dict:
    from faster_whisper import WhisperModel

    model = WhisperModel(model_size, device="cpu", compute_type="int8")
    segments, info = model.transcribe(
        audio_path,
        language="ar",
        beam_size=5,
        vad_filter=True,
        initial_prompt=WHISPER_DARIJA_HINT,
    )
    text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
    return {
        "ok": True,
        "engine": "whisper",
        "model": model_size,
        "language": getattr(info, "language", "ar"),
        "durationSec": round(float(getattr(info, "duration", 0.0)), 2),
        "text": text,
    }


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    parser = argparse.ArgumentParser(description="Transcribe WhatsApp voice notes (Darija-tuned).")
    parser.add_argument("audio_path", help="Path to local audio file (.ogg/.opus/.wav/.mp3)")
    parser.add_argument("--engine", choices=["auto", "gemini", "whisper"], default="auto")
    parser.add_argument("--model", default="", help="Gemini model name or Whisper size (e.g. small, medium)")
    args = parser.parse_args()

    if not os.path.isfile(args.audio_path):
        print(json.dumps({"ok": False, "error": f"Audio file not found: {args.audio_path}"}, ensure_ascii=False))
        return 1

    has_gemini_key = bool(os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY"))
    engine = args.engine
    if engine == "auto":
        engine = "gemini" if has_gemini_key else "whisper"

    try:
        if engine == "gemini":
            result = transcribe_gemini(args.audio_path, args.model or "gemini-3.5-flash-lite")
        else:
            result = transcribe_whisper(args.audio_path, args.model or "medium")
            result["note"] = (
                "Offline faster-whisper fallback used (GEMINI_API_KEY not set). "
                "Set GEMINI_API_KEY for higher accuracy on Algerian Darija + French code-switching."
            )
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "engine": engine, "error": str(exc)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
