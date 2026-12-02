# Turns WhatsApp voice notes into text (Hebrew first), fully offline on the GitHub runner, free.
# Reads one audio file path per line on stdin, prints one JSON line {"path", "text"} per file.
import sys, json, os
from faster_whisper import WhisperModel
model = WhisperModel(os.environ.get("WHISPER_MODEL", "medium"), device="cpu", compute_type="int8")
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    path = line.strip()
    if not path:
        continue
    try:
        segs, info = model.transcribe(path, language=None, beam_size=1, vad_filter=True)
        text = " ".join(s.text.strip() for s in segs).strip()
        print(json.dumps({"path": path, "text": text, "lang": info.language}, ensure_ascii=False), flush=True)
    except Exception as e:
        print(json.dumps({"path": path, "error": str(e)}), flush=True)
