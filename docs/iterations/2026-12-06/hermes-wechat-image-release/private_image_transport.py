"""Fixed official OpenAI request and fixed local Agent WeChat attachment API."""
import base64,json,os,runpy,stat
from pathlib import Path
from secrets import token_hex
from urllib.request import Request,build_opener,ProxyHandler,HTTPRedirectHandler
from .dm_image import check_png,deliver_image,approved_owner_from_contacts,requested_image
from .household_capabilities import verified_contacts

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs): return None

def json_response(client,req,limit,timeout):
    with client.open(req,timeout=timeout) as r:
        payload=r.read(limit+1)
    if len(payload)>limit:raise ValueError('response too large')
    value=json.loads(payload)
    if not isinstance(value,dict):raise ValueError('invalid response')
    return value

def private_text(path,limit=4096):
    flags=os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK
    with os.fdopen(os.open(path,flags),'rb') as fd:
        s=os.fstat(fd.fileno())
        if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.geteuid() or s.st_mode&0o077 or s.st_size>limit:
            raise ValueError('private settings not available')
        return fd.read(limit+1).decode().strip()

def generate(prompt,key,client):
    if not isinstance(key,str) or not key.startswith('sk-proj-') or not prompt:raise ValueError('invalid configuration')
    body={'model':'gpt-image-2','prompt':prompt,'size':'1024x1024','n':1,'quality':'low','output_format':'png'}
    req=Request('https://api.openai.com/v1/images/generations',data=json.dumps(body).encode(),
                headers={'Authorization':'Bearer '+key,'Content-Type':'application/json'},method='POST')
    v=json_response(client,req,12_000_000,80)
    rows=v.get('data')
    if not isinstance(rows,list) or len(rows)!=1 or not isinstance(rows[0],dict):raise ValueError('missing image')
    out=base64.b64decode(rows[0].get('b64_json',''),validate=True)
    check_png(out);return out

def upload(data,name,media_type,account_path,token,client):
    check_png(data)
    if name!='generated-image.png' or media_type!='image/png' or not account_path.startswith('/v1/accounts/') or '/' in account_path[13:]:
        raise ValueError('invalid image target')
    boundary='dmimage-'+token_hex(16)
    part=(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\nContent-Type: image/png\r\n\r\n').encode()
    body=part+data+f'\r\n--{boundary}--\r\n'.encode()
    req=Request('http://127.0.0.1:6174'+account_path+'/uploads',data=body,headers={
        'Authorization':'Bearer '+token,'Content-Type':'multipart/form-data; boundary='+boundary},method='POST')
    return json_response(client,req,64_000,20).get('id')

def admit_image(home,event,seen_at):
    # Disabled unless a restricted operator-installed activation file exists.
    if event.chat_kind!='dm' or event.kind!='text':return None
    try:
        t=int(private_text(home/'private-image-enabled',32))
        actor=approved_owner_from_contacts(verified_contacts(home))
        return t if requested_image(event,actor,seen_at,t) is not None else None
    except (OSError,ValueError,KeyError,TypeError):return None

def handle_image(home,bridge,event,seen_at,activated):
    def owner():
        try:
            if int(private_text(home/'private-image-enabled',32))!=activated:return None
            return approved_owner_from_contacts(verified_contacts(home))
        except (OSError,ValueError,TypeError):return None
    if owner()!=event.sender:return 'owner_changed'
    try:
        provider_key=private_text(home/'openai-dm-image.key')
        transport=runpy.run_path(str(home/'zhuning-wx'))
        bearer=transport['secret']('wx-read-send.key')
        source=build_opener(ProxyHandler(),NoRedirect())
        local=build_opener(ProxyHandler({}),NoRedirect())
    except (OSError,ValueError,KeyError,TypeError):return 'generation_unverified'
    # Adapter claimed the exact event in the persistent ingress ledger before calling.
    return deliver_image(event=event,checked_owner=event.sender,seen_at=seen_at,activated_at=activated,
        claim=lambda _key:True,generate=lambda prompt:generate(prompt,provider_key,source),
        upload=lambda raw,n,t:upload(raw,n,t,bridge.account_path,bearer,local),
        send=lambda body,key:bridge.request(bridge.account_path+'/sends','POST',body,key),recheck=owner)
