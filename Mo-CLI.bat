@echo off
cd /d "%~dp0"
echo === ITP CLI ===
echo - Nap the lan dau: node client\app.mjs import-token --token your.tok --transfer-pin "..." --pin "..."
echo - Chay CLI chat  : node client\app.mjs start
echo - Mo giao dien   : node client\app.mjs ui
cmd /k
