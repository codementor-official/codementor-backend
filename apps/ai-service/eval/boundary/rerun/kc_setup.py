"""Local Keycloak (localhost:8080) only: test client + 3 test users for the eval rerun."""
import json, secrets, sys, httpx
KC = "http://localhost:8080"
# usage: python kc_setup.py <backend .env of the local stack> <output test-users.env>
ENV_FILE, OUT = sys.argv[1], sys.argv[2]
env = dict(l.split("=", 1) for l in open(ENV_FILE).read().splitlines() if "=" in l and not l.startswith("#"))
tok = httpx.post(f"{KC}/realms/master/protocol/openid-connect/token",
                 data={"grant_type": "password", "client_id": "admin-cli", "username": "admin", "password": "admin"}).json()["access_token"]
h = {"Authorization": f"Bearer {tok}"}
R = f"{KC}/admin/realms/codementor"
def ok(r):
    assert r.status_code in (200, 201, 204, 409), (r.status_code, r.text[:300]); return r
ok(httpx.post(f"{R}/clients", headers=h, json={"clientId": "codementor-test", "publicClient": True,
   "directAccessGrantsEnabled": True, "standardFlowEnabled": False, "enabled": True}))
ok(httpx.post(f"{R}/clients", headers=h, json={"clientId": env["KEYCLOAK_USER_SERVICE_CLIENT_ID"], "publicClient": False,
   "secret": env["KEYCLOAK_USER_SERVICE_CLIENT_SECRET"], "serviceAccountsEnabled": True, "standardFlowEnabled": False,
   "directAccessGrantsEnabled": False, "enabled": True}))
# service account of the user-service client may manage users (core-service identity calls)
cid = httpx.get(f"{R}/clients", headers=h, params={"clientId": env["KEYCLOAK_USER_SERVICE_CLIENT_ID"]}).json()[0]["id"]
sa = httpx.get(f"{R}/clients/{cid}/service-account-user", headers=h).json()["id"]
rm = httpx.get(f"{R}/clients", headers=h, params={"clientId": "realm-management"}).json()[0]["id"]
roles = [r for r in httpx.get(f"{R}/clients/{rm}/roles", headers=h).json() if r["name"] in ("manage-users", "view-users", "query-users")]
ok(httpx.post(f"{R}/users/{sa}/role-mappings/clients/{rm}", headers=h, json=roles))
out = []
for role, name, realm_role in (("LECTURER", "eval-lecturer", "lecturer"), ("ADMIN", "eval-admin", "admin"), ("STUDENT", "eval-student", "learner")):
    pw = secrets.token_urlsafe(18)
    email = f"{name}@eval.localhost"
    ok(httpx.post(f"{R}/users", headers=h, json={"username": email, "email": email, "emailVerified": True, "enabled": True,
       "firstName": "Eval", "lastName": role.title(), "credentials": [{"type": "password", "value": pw, "temporary": False}]}))
    uid = httpx.get(f"{R}/users", headers=h, params={"username": email, "exact": "true"}).json()[0]["id"]
    ok(httpx.put(f"{R}/users/{uid}/reset-password", headers=h, json={"type": "password", "value": pw, "temporary": False}))
    rr = httpx.get(f"{R}/roles/{realm_role}", headers=h).json()
    ok(httpx.post(f"{R}/users/{uid}/role-mappings/realm", headers=h, json=[rr]))
    out += [f"TEST_{role}_USER={email}", f"TEST_{role}_PASS={pw}"]
open(OUT, "w").write("# local Keycloak test accounts (localhost only)\n" + "\n".join(out) + "\n")
# self-check: each account gets a token with the right realm role
import base64
for role in ("LECTURER", "ADMIN", "STUDENT"):
    u = next(l.split("=",1)[1] for l in out if l.startswith(f"TEST_{role}_USER="))
    p = next(l.split("=",1)[1] for l in out if l.startswith(f"TEST_{role}_PASS="))
    t = httpx.post(f"{KC}/realms/codementor/protocol/openid-connect/token", data={"grant_type": "password", "client_id": "codementor-test", "username": u, "password": p}).json()["access_token"]
    claims = json.loads(base64.urlsafe_b64decode(t.split(".")[1] + "=="))
    print(role, claims.get("email"), claims.get("realm_access", {}).get("roles"), claims["iss"])
