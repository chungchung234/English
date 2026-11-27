"""Deploy schema through HTTPS Management API and function through pinned CLI.
No database port, local Docker service, or long-running application server.
Requires provider authorization; never prints tokens or HTTP response bodies.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent.parent

def migration_sql(source: str, version: str = '202611090001') -> str:
    if not re.fullmatch(r'[0-9]{12,14}', version):
        raise ValueError('Invalid migration version')
    digest = hashlib.sha256(source.encode()).hexdigest()
    # Exact checksum transition for removing a personal seed from the published
    # approval migration. Existing DB approvals are retained; no SQL is replayed.
    privacy_transition = ""
    if version == '202611090003' and digest == '74e8378dda10a47704a000a8b7285628632b0a45ae3bca7e525536b20db14df9':
        privacy_transition = """if existing = 'a1b440a67378e71c4e99440cee5de05ed84f6d77e0fee367e34689a52c7914a9' then
update loop_private.migrations set sha256 = '74e8378dda10a47704a000a8b7285628632b0a45ae3bca7e525536b20db14df9' where version = '202611090003';
existing := '74e8378dda10a47704a000a8b7285628632b0a45ae3bca7e525536b20db14df9';
end if;"""
    # The complete migration and its marker commit atomically. A changed existing
    # migration is refused; future schema changes must be separate migrations.
    literal = source.replace("'", "''")
    return f"""begin;
select pg_advisory_xact_lock(782410639);
create schema if not exists loop_private;
revoke all on schema loop_private from public, anon, authenticated;
create table if not exists loop_private.migrations(version text primary key, sha256 text not null);
do $loop_setup$
declare existing text;
begin
select sha256 into existing from loop_private.migrations where version='{version}';
{privacy_transition}
if existing is not null and existing <> '{digest}' then
raise exception 'Existing migration checksum differs; create a new migration';
end if;
if existing is null then
execute '{literal}';
insert into loop_private.migrations values ('{version}','{digest}');
end if;
end $loop_setup$;
commit;"""

def management_request(ref, token, path, method='GET', payload=None):
    request=urllib.request.Request(
        f'https://api.supabase.com/v1/projects/{ref}/{path}',
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={'Authorization':'Bearer '+token,'Content-Type':'application/json'},method=method)
    try:
        with urllib.request.urlopen(request,timeout=90) as response:
            data=response.read()
            return json.loads(data) if data else None
    except urllib.error.HTTPError as error:
        raise SystemExit(f'Supabase {path.split("/")[0]} request failed (HTTP {error.code}). Check deployment token permissions; no provider response printed.')
    except urllib.error.URLError:
        raise SystemExit('Supabase management could not connect. Check destination access and provider availability.')

def deploy_function_https(ref, token):
    # Same Management API used by --use-api, without local token-format checks.
    import uuid
    boundary = 'loop-' + uuid.uuid4().hex
    parts = []
    metadata = json.dumps({'name': 'coach', 'entrypoint_path': 'index.ts', 'verify_jwt': False}).encode()
    parts.append(b'--'+boundary.encode()+b'\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n'+metadata+b'\r\n')
    for name in ('index.ts', 'core.ts', 'policy.ts', 'enhancements.ts', 'weekly.ts', 'temporal-context.ts', 'conversation-memory.ts','background.ts', 'review-learning.ts', 'opening-policy.ts', 'live-context.ts', 'character-viewpoints.ts', 'shared-exchanges.ts', 'authored-dialogue.ts', 'dialogue-continuity.ts', 'verified-speech.ts', 'mia-roleplay.ts', 'juno-voice.ts', 'alex-voice.ts', 'mia-voice.ts'):
        parts.append(b'--'+boundary.encode()+b'\r\nContent-Disposition: form-data; name="file"; filename="'+name.encode()+b'"\r\nContent-Type: application/typescript\r\n\r\n'+(ROOT/'supabase/functions/coach'/name).read_bytes()+b'\r\n')
    parts.append(b'--'+boundary.encode()+b'--\r\n')
    request = urllib.request.Request(f'https://api.supabase.com/v1/projects/{ref}/functions/deploy?slug=coach',
        data=b''.join(parts), headers={'Authorization': 'Bearer '+token, 'Content-Type': 'multipart/form-data; boundary='+boundary}, method='POST')
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            result = json.load(response)
        if result.get('status') != 'ACTIVE':
            raise SystemExit('Function deployment did not report ACTIVE.')
    except urllib.error.HTTPError as error:
        raise SystemExit(f'Function HTTPS deployment failed (HTTP {error.code}); no provider response printed.')

def main():
    ref = os.environ.get('SUPABASE_PROJECT_REF', '')
    token = os.environ.get('SUPABASE_ACCESS_TOKEN', '')
    if not re.fullmatch(r'[a-z0-9]{20}', ref):
        raise SystemExit('SUPABASE_PROJECT_REF must be the 20-character project reference.')
    if not token:
        raise SystemExit('SUPABASE_ACCESS_TOKEN is missing. Supply it through secure environment settings.')
    if '--apply' not in sys.argv:
        print('Preflight passed. --apply deploys the database migration and coach function.')
        return
    metadata=management_request(ref,token,'secrets')
    if not isinstance(metadata,list):
        raise SystemExit('Could not verify the function secret names.')
    names={item.get('name') for item in metadata}
    if not names.intersection({'OPENAI_API_KEY', 'OPEN_API_KEY'}):
        raise SystemExit('Set OPENAI_API_KEY in the project Edge Functions Secrets before deploying.')
    if 'ALLOWED_ORIGINS' not in names:
        origin=os.environ.get('PUBLIC_SITE_ORIGIN','https://chungchung234.github.io')
        import urllib.parse
        parsed=urllib.parse.urlsplit(origin)
        if parsed.scheme!='https' or parsed.path or parsed.query or parsed.fragment or parsed.username or not parsed.hostname:
            raise SystemExit('PUBLIC_SITE_ORIGIN must be a complete HTTPS origin without a path.')
        management_request(ref,token,'secrets','POST',[{'name':'ALLOWED_ORIGINS','value':origin}])
        print('Configured the public site origin. Existing configured origins are preserved.')
    for migration in sorted((ROOT/'supabase/migrations').glob('*.sql')):
        version=migration.name.split('_',1)[0]
        management_request(ref,token,'database/query','POST',{'query':migration_sql(migration.read_text(),version)})
        print('Database migration '+version+' committed or verified already applied.')
    # Runtime and RLS both read the private DB list; do not snapshot approvals
    # into a second secret that goes stale when an account is added or revoked.
    approvals=management_request(ref,token,'database/query','POST',{'query':'select email from loop_private.approved_emails order by email'})
    emails=','.join(row['email'] for row in approvals)
    if not emails:
        raise SystemExit('At least one approved email is required before enabling invite access.')
    management_request(ref,token,'secrets','POST',[{'name':'ACCESS_MODE','value':'invite'}])
    print('Invite-only Edge access uses current database approvals.')
    if '--https-function' in sys.argv:
        deploy_function_https(ref,token)
        print('Coach function deployed through HTTPS Management API.')
        return
    cli_env = {**os.environ, 'SUPABASE_HOME': str(ROOT.parent/'.supabase-cli')}
    # Provider secrets must already be configured in the dashboard. The proxy
    # OpenAI binding is deliberately NOT forwarded into another provider.
    result=subprocess.run([str(ROOT/'node_modules/.bin/supabase'), 'functions', 'deploy', 'coach',
        '--remote='+ref, '--use-api', '--no-verify-jwt', '--yes'], cwd=ROOT, env=cli_env)
    if result.returncode:
        raise SystemExit('Function deployment failed; the DB migration is retained and safe to retry.')
    print('Coach function deployed. Runtime origin/auth/voice/backup acceptance checks remain required.')

if __name__ == '__main__':
    main()
