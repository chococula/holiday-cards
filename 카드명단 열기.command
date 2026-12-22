#!/bin/bash
cd "$(dirname "$0")" || exit 1
if [ ! -x .venv/bin/python ]; then
  python3 -m venv .venv && .venv/bin/pip install -q openpyxl || exit 1
fi
.venv/bin/python holiday_cards.py "$@"
