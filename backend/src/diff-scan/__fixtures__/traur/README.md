# traur corpus subset

Source: https://github.com/Sohimaster/traur, `tests/corpus` at commit `1e47309f` (MIT, see `LICENSE` and `NOTICE`).

- `malicious/` contains all 7 cases of the traur malicious corpus. `benign_eval_pkgver` is a harmless control case.
- `benign/` contains the 13 of 46 benign packages that triggered at least one diff-scan rule on 2026-11-01.
- `malicious/missing_install_script/.SRCINFO` is our addition. CAUR-INSTALL-MISSING only runs when the scan contains the `.SRCINFO`.

Each `CASE` file is unchanged from traur. The specs do not scan `CASE` files.
