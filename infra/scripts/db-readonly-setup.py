#!/usr/bin/env python3
"""Mint the ziyarati_readonly credential without ever printing or storing the password in plaintext.

  1. generates a random password in memory
  2. writes {username,password,host,port,dbname} to the Secrets Manager container created by
     Terraform (zt/<env>/db-readonly), via a 0600 temp file that is deleted immediately
  3. writes ONLY a SCRAM-SHA-256 verifier to --out, for infra/runbooks/sql/db-readonly-role.sql

Nothing secret is printed. Stdlib only. Requires `aws` on PATH with permission on the secret.

  python db-readonly-setup.py --host <rds endpoint> --out <dir> [--env production] [--region eu-central-1]
"""
import argparse, base64, hashlib, hmac, json, os, secrets, subprocess, sys, tempfile

ITERATIONS = 4096  # Postgres default scram_iterations


def scram_verifier(password: str) -> str:
    salt = os.urandom(16)
    salted = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, ITERATIONS)
    client_key = hmac.new(salted, b"Client Key", hashlib.sha256).digest()
    stored_key = hashlib.sha256(client_key).digest()
    server_key = hmac.new(salted, b"Server Key", hashlib.sha256).digest()
    b64 = lambda b: base64.b64encode(b).decode()
    return f"SCRAM-SHA-256${ITERATIONS}:{b64(salt)}${b64(stored_key)}:{b64(server_key)}"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", required=True)
    ap.add_argument("--out", required=True, help="directory for readonly.verifier (no plaintext)")
    ap.add_argument("--env", default="production")
    ap.add_argument("--region", default="eu-central-1")
    ap.add_argument("--dbname", default="ziyarati")
    ap.add_argument("--user", default="ziyarati_readonly")
    a = ap.parse_args()

    password = secrets.token_urlsafe(32)
    verifier = scram_verifier(password)
    payload = json.dumps({"username": a.user, "password": password, "host": a.host, "port": 5432, "dbname": a.dbname})

    fd, path = tempfile.mkstemp(suffix=".json")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(payload)
        r = subprocess.run(
            ["aws", "secretsmanager", "put-secret-value", "--region", a.region,
             "--secret-id", f"zt/{a.env}/db-readonly", "--secret-string", f"file://{path}",
             "--query", "VersionId", "--output", "text"],
            capture_output=True, text=True)
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    if r.returncode != 0:
        print("put-secret-value failed:", r.stderr.strip().splitlines()[-1:] or r.returncode, file=sys.stderr)
        return 1

    os.makedirs(a.out, exist_ok=True)
    out = os.path.join(a.out, "readonly.verifier")
    with open(out, "w") as f:
        f.write(verifier)
    print(f"secret zt/{a.env}/db-readonly updated (version {r.stdout.strip()}); verifier written to {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
