from html.parser import HTMLParser
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile
import sys

if '--icon' in sys.argv:
    from PIL import Image
    logo_path = Path('app/web/aurora-logo.png')
    if not logo_path.is_file():
        raise SystemExit(f'YouSound Logo nicht gefunden: {logo_path}')
    image = Image.open(logo_path).convert('RGBA').resize((256, 256), Image.Resampling.LANCZOS)
    target = Path('build/YouSound.ico')
    target.parent.mkdir(exist_ok=True)
    image.save(target, sizes=[(16,16), (24,24), (32,32), (48,48), (64,64), (128,128), (256,256)])
    version = Path('build/YouSound.version')
    version.write_text("""VSVersionInfo(
  ffi=FixedFileInfo(filevers=(1, 3, 4, 0), prodvers=(1, 3, 4, 0),
    mask=0x3f, flags=0x0, OS=0x40004, fileType=0x1, subtype=0x0, date=(0, 0)),
  kids=[StringFileInfo([StringTable('040704B0', [
    StringStruct('CompanyName', 'YouSound'),
    StringStruct('FileDescription', 'YouSound für Windows'),
    StringStruct('FileVersion', '1.3.4'),
    StringStruct('InternalName', 'YouSound'),
    StringStruct('LegalCopyright', 'Copyright © 2026 YouSound'),
    StringStruct('OriginalFilename', 'YouSound.exe'),
    StringStruct('ProductName', 'YouSound'),
    StringStruct('ProductVersion', '1.3.4')
  ])]), VarFileInfo([VarStruct('Translation', [1031, 1200])])]
)\n""", encoding='utf8')
    print(target, version)
    raise SystemExit

class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.dialogs = set()
        self.open_dialog = False
        self.ids = set()

    def handle_starttag(self, tag, attrs):
        data = dict(attrs)
        if tag == 'dialog':
            assert not self.open_dialog
            self.open_dialog = True
            self.dialogs.add(data['id'])
        if 'id' in data:
            assert data['id'] not in self.ids
            self.ids.add(data['id'])
        if 'src' in data:
            assert (Path('app/web') / data['src']).is_file()

    def handle_endtag(self, tag):
        if tag == 'dialog':
            assert self.open_dialog
            self.open_dialog = False

page = Page()
page.feed(Path('app/web/index.html').read_text(encoding='utf8'))
assert not page.open_dialog and page.dialogs == {'modal'}

files = ['.package.py', 'main.pyw', 'start.bat', 'build_exe.bat', 'build_windows.py', 'README.md', 'requirements.txt', 'YouSound.iss',
         'app/__init__.py', 'app/backend.py', 'app/browser_login.py', 'app/version.py',
         'app/web/cover-placeholder.svg', 'app/web/index.html', 'app/web/style.css', 'app/web/app.js', 'app/web/ui.js',
         'app/web/aurora-logo.png', 'app/web/android-auto-preview.html', 'app/web/virtual-list.js', 'app/web/playback-logic.js']
files.extend(path.as_posix() for path in sorted(Path('tests').glob('test_*.py')))
files.extend(path.as_posix() for path in sorted(Path('tests').glob('*.test.js')))
target = Path('../YouSound.zip').resolve()
with ZipFile(target, 'w', ZIP_DEFLATED) as archive:
    for filename in files:
        archive.write(filename, filename)
with ZipFile(target) as archive:
    assert archive.testzip() is None
    assert len(archive.namelist()) == len(files)
print(f'{len(files)} files, {target.stat().st_size} bytes')
