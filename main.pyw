"""YouSound windowed Windows entry point."""
import os
import subprocess
import sys
from pathlib import Path


if __name__ == '__main__':
    try:
        if os.name == 'nt':
            from ctypes import windll
            windll.shell32.SetCurrentProcessExplicitAppUserModelID('YouSound.Desktop.Player')
        if os.name == 'nt' and not getattr(sys, 'frozen', False):
            venv = Path(__file__).resolve().parent / '.venv'
            pythonw = venv / 'Scripts' / 'pythonw.exe'
            if pythonw.is_file() and Path(sys.prefix).resolve() != venv:
                subprocess.Popen([str(pythonw), str(Path(__file__).resolve()), *sys.argv[1:]])
                raise SystemExit(0)

        from app.backend import main, run_internal_login_helper, run_local_server
        login_mode = '--login-only' in sys.argv
        server_mode = '--server' in sys.argv or Path(sys.executable).stem.lower() in ('yousoundlocal', 'auroramusiclocal')
        if login_mode:
            raise SystemExit(0 if run_internal_login_helper() else 2)
        run_local_server() if server_mode else main()
    except Exception as error:
        if os.name != 'nt':
            raise
        from ctypes import windll
        windll.user32.MessageBoxW(
            None,
            f'YouSound konnte nicht gestartet werden.\n\n{error}\n\n'
            'Starte die Quellversion beim ersten Mal mit start.bat. '
            'Prüfe bei einem WebView-Fehler die Installation von Microsoft Edge WebView2.',
            'YouSound', 0x10,
        )
        raise SystemExit(1)
