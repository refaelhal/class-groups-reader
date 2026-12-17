# Prints the plain text of a school file (PDF, Word, PowerPoint, text) so the server can judge what it says.
# Usage: python3 doctext.py <path> <file name>. Free, offline. PDF needs pypdf (requirements.txt); others need nothing.
import sys, re, zipfile, html, os
FULL = os.environ.get('DOC_FULL') == '1'  # 17 Dec: whole file for a calendar attachment read
path, name = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else '').lower()
out = ''
try:
    if name.endswith('.pdf') or open(path, 'rb').read(4) == b'%PDF':
        from pypdf import PdfReader
        r = PdfReader(path)
        out = '\n'.join((p.extract_text() or '') for p in (r.pages if FULL else r.pages[:10]))
    elif name.endswith(('.docx', '.pptx', '.xlsx')) or zipfile.is_zipfile(path):
        z = zipfile.ZipFile(path)
        parts = [n for n in z.namelist() if re.match(r'(word/document|ppt/slides/slide\d+|xl/sharedStrings)\.xml$', n)]
        parts.sort(key=lambda n: int(re.sub(r'\D', '', n) or 0))
        for n in parts[:30]:
            x = z.read(n).decode('utf8', 'ignore')
            x = re.sub(r'</w:p>|</a:p>|</si>', '\n', x)
            out += html.unescape(re.sub(r'<[^>]+>', '', x)) + '\n'
    elif name.endswith(('.txt', '.csv')):
        out = open(path, 'rb').read(20000).decode('utf8', 'ignore')
except Exception as e:
    out = ''
print(re.sub(r'[ \t]+', ' ', re.sub(r'\n\s*\n+', '\n', out)).strip()[:(60000 if FULL else 4000)])
