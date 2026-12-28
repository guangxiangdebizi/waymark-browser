#!/usr/bin/env python3
"""Read a browser cookie database and hand Node the symmetric key plus the encrypted rows (#8).

Standard library only (sqlite3, ctypes, json, shutil, tempfile, base64, hashlib, subprocess). This helper never does
the bulk AES itself -- Python's stdlib has no AES -- it only unwraps the OS key (Windows DPAPI, macOS Keychain, the
Linux keyring through secret-tool, or Chromium's fixed key) so Node can decrypt every cookie with node:crypto and zero pip packages.

Protocol: a JSON request on stdin, a JSON reply on stdout.
  request  {family, platform, cookieDb, localState?, keychainService?, keychainAccount?, keyring?, secretTool?, maxRows?}
  reply    {scheme, keyB64?, keysB64?: {v10: [...], v11: [...]}, rows:[...], v20Skipped, warnings:[...]}  or  {error}
Values are returned still encrypted (valueB64); plaintext only for Firefox, which stores cookies unencrypted.
"""
import base64
import json
import os
import shutil
import sqlite3
import sys
import tempfile

CHROME_EPOCH_OFFSET = 11644473600  # seconds between 1601-01-01 (Chrome/WebKit epoch) and 1970-01-01


def _win_share_copy(src, dst):
    """Copy a file Windows holds open by opening it with full share flags via CreateFileW (ctypes)."""
    import ctypes
    from ctypes import wintypes

    GENERIC_READ = 0x80000000
    FILE_SHARE_ALL = 0x01 | 0x02 | 0x04  # READ | WRITE | DELETE
    OPEN_EXISTING = 3
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateFileW.restype = wintypes.HANDLE
    handle = kernel32.CreateFileW(src, GENERIC_READ, FILE_SHARE_ALL, None, OPEN_EXISTING, 0x80, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        with os.fdopen(_handle_to_fd(handle), "rb", closefd=True) as fh, open(dst, "wb") as out:
            shutil.copyfileobj(fh, out)
    except Exception:
        kernel32.CloseHandle(handle)
        raise


def _handle_to_fd(handle):
    import msvcrt
    return msvcrt.open_osfhandle(handle, os.O_RDONLY)


def copy_db(src, tmpdir):
    """Copy the DB (and any -wal/-shm sidecars) somewhere we can open read-only while the browser runs."""
    dst = os.path.join(tmpdir, "cookies.db")
    try:
        shutil.copy2(src, dst)
    except (PermissionError, OSError):
        if sys.platform.startswith("win"):
            _win_share_copy(src, dst)
        else:
            raise
    for suffix in ("-wal", "-shm"):
        side = src + suffix
        if os.path.exists(side):
            try:
                shutil.copy2(side, dst + suffix)
            except OSError:
                pass
    return dst


def read_rows(db_path, query, mapper, max_rows):
    # The copy is ours, so it is opened to write: only then SQLite takes in what the browser has written to the -wal and
    # not to the file yet. Opened as immutable it would read the file alone, without the newest cookies (#87).
    conn = sqlite3.connect(db_path)
    try:
        conn.text_factory = bytes
        cur = conn.execute(query)
        out = []
        for row in cur:
            out.append(mapper(row))
            if len(out) >= max_rows:
                break
        return out
    finally:
        conn.close()


def _text(value):
    return value.decode("utf-8", "replace") if isinstance(value, (bytes, bytearray)) else ("" if value is None else str(value))


def _int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def chromium_rows(db_path, max_rows):
    """encrypted_value stays encrypted (base64); note v20 app-bound rows we cannot unwrap here."""
    skipped = {"n": 0}
    cols = "host_key, name, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, last_access_utc, value"

    def mapper(row):
        host, name, enc, path, expires, secure, httponly, samesite, last_access, plain = row
        enc = enc or b""
        if enc[:3] == b"v20":
            skipped["n"] += 1
        return {
            "host": _text(host), "name": _text(name), "path": _text(path) or "/",
            "valueB64": base64.b64encode(enc).decode("ascii"),
            "plain": _text(plain),
            "expires": max(0, _int(expires) // 1000000 - CHROME_EPOCH_OFFSET) if _int(expires) else 0,
            "secure": 1 if _int(secure) else 0, "httpOnly": 1 if _int(httponly) else 0,
            "sameSite": _int(samesite), "lastAccess": max(0, _int(last_access) // 1000000 - CHROME_EPOCH_OFFSET) if _int(last_access) else 0,
        }

    rows = read_rows(db_path, "SELECT %s FROM cookies" % cols, mapper, max_rows)
    return rows, skipped["n"]


def firefox_rows(db_path, max_rows):
    cols = "host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, lastAccessed"

    def mapper(row):
        host, name, value, path, expiry, secure, httponly, samesite, last_access = row
        return {
            "host": _text(host), "name": _text(name), "value": _text(value), "path": _text(path) or "/",
            "expires": _int(expiry), "secure": 1 if _int(secure) else 0, "httpOnly": 1 if _int(httponly) else 0,
            "sameSite": _int(samesite), "lastAccess": _int(last_access) // 1000000 if _int(last_access) else 0,
        }

    return read_rows(db_path, "SELECT %s FROM moz_cookies" % cols, mapper, max_rows)


def windows_master_key(local_state_path):
    """DPAPI-unwrap os_crypt.encrypted_key from Local State via CryptUnprotectData (ctypes); returns a 32-byte AES key."""
    import ctypes
    from ctypes import wintypes

    with open(local_state_path, "r", encoding="utf-8") as fh:
        encrypted_key = json.load(fh)["os_crypt"]["encrypted_key"]
    blob = base64.b64decode(encrypted_key)
    if blob[:5] != b"DPAPI":
        raise ValueError("encrypted_key is not a DPAPI blob")

    class DATA_BLOB(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    payload = blob[5:]
    blob_in = DATA_BLOB(len(payload), ctypes.cast(ctypes.create_string_buffer(payload, len(payload)), ctypes.POINTER(ctypes.c_char)))
    blob_out = DATA_BLOB()
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    if not crypt32.CryptUnprotectData(ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        ctypes.WinDLL("kernel32", use_last_error=True).LocalFree(blob_out.pbData)


def pbkdf2_key(password, iterations):
    """The classic Chromium CBC key: PBKDF2-HMAC-SHA1(password, "saltysalt", iterations) -> 16-byte AES-128 key."""
    import hashlib
    return hashlib.pbkdf2_hmac("sha1", password, b"saltysalt", iterations, dklen=16)


def macos_password(service, account):
    import subprocess
    result = subprocess.run(["security", "find-generic-password", "-wa", account, "-s", service],
                            capture_output=True, text=True, timeout=10)
    if result.returncode != 0:
        raise RuntimeError("Keychain entry %r not found (%s)" % (service, (result.stderr or "").strip()[:120]))
    return result.stdout.strip().encode("utf-8")


def linux_password(tool, application):
    """The password Chromium keeps in the login keyring (libsecret), by the name of the application."""
    import subprocess
    try:
        result = subprocess.run([*tool, "lookup", "application", application], capture_output=True, text=True, timeout=10)
    except FileNotFoundError:
        raise RuntimeError("secret-tool is not installed (package libsecret-tools or libsecret)")
    except subprocess.TimeoutExpired:
        raise RuntimeError("the login keyring did not answer; it may be locked")
    password = result.stdout.rstrip("\n")
    if result.returncode != 0 or not password:
        raise RuntimeError("the login keyring has no key of this browser")
    return password.encode("utf-8")


def linux_keys(req, rows, warnings):
    """Chromium says in front of each value which key sealed it: v10 its own fixed one, v11 the one in the login keyring.
    Some versions sealed with an empty password when the keyring did not answer, so that one is tried last."""
    def b64(password):
        return base64.b64encode(pbkdf2_key(password, 1)).decode("ascii")

    keys = {"v10": [b64(b"peanuts"), b64(b"")], "v11": [b64(b"")]}
    sealed = sum(1 for row in rows if base64.b64decode(row["valueB64"])[:3] == b"v11")
    if sealed:
        try:
            keys["v11"].insert(0, b64(linux_password(req.get("secretTool") or ["secret-tool"], req.get("keyring") or "chrome")))
        except RuntimeError as error:
            warnings.append("%d cookie(s) are sealed with the login keyring and cannot be read: %s." % (sealed, error))
    return keys


def handle(req):
    warnings = []
    tmpdir = tempfile.mkdtemp(prefix="wm-cookies-")
    try:
        db_path = copy_db(req["cookieDb"], tmpdir)
        if req.get("family") == "firefox":
            return {"scheme": "plain", "rows": firefox_rows(db_path, req.get("maxRows", 5000)), "v20Skipped": 0, "warnings": warnings}
        rows, v20 = chromium_rows(db_path, req.get("maxRows", 5000))
        if v20:
            warnings.append("%d cookie(s) use App-Bound Encryption (v20) and were skipped; they need the browser's own app-bound key." % v20)
        platform = req.get("platform") or sys.platform
        if platform.startswith("win"):
            key, scheme = windows_master_key(req["localState"]), "v10-gcm"
        elif platform == "darwin":
            key, scheme = pbkdf2_key(macos_password(req["keychainService"], req.get("keychainAccount") or req["keychainService"].split(" ")[0]), 1003), "cbc"
        else:
            return {"scheme": "cbc", "keysB64": linux_keys(req, rows, warnings), "rows": rows, "v20Skipped": v20, "warnings": warnings}
        return {"scheme": scheme, "keyB64": base64.b64encode(key).decode("ascii"), "rows": rows, "v20Skipped": v20, "warnings": warnings}
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def main():
    try:
        request = json.loads(sys.stdin.read() or "{}")
        sys.stdout.write(json.dumps(handle(request)))
    except Exception as error:  # a single structured error line is easier for Node than a traceback
        sys.stdout.write(json.dumps({"error": "%s: %s" % (type(error).__name__, error)}))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
