@echo off
rem Builds WickChart.exe: one file that holds the app, the UI and the MT5 collector.
rem Needs: Rust, Node.js, Python 3 with MetaTrader5 + numpy, and WebView2 (included in Windows 11).
setlocal
cd /d "%~dp0"

echo [1/4] Core tests
cargo test -q -p wick_core || goto :fail

echo [2/4] Collector (PyInstaller)
python -m pip install --quiet pyinstaller || goto :fail
python -m PyInstaller --noconfirm --log-level WARN --onefile --name collector --distpath collector\dist --workpath collector\build --specpath collector\build collector\collector.py || goto :fail

echo [3/4] App (Tauri)
pushd app
call npm ci --silent || (popd & goto :fail)
call npx tauri build --no-bundle || (popd & goto :fail)
popd

echo [4/4] Copy
copy /y target\release\wickchart.exe WickChart.exe >nul || goto :fail
echo.
echo Done: %cd%\WickChart.exe
exit /b 0

:fail
echo.
echo BUILD FAILED
exit /b 1
