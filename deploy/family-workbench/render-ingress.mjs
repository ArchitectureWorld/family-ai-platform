import { readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [originalLan, originalMember, originalCommon, output] = process.argv.slice(2);
if ([originalLan,originalMember,originalCommon,output].some(path=>!path?.startsWith('/'))) {
  throw Error('Expected absolute LAN_CONF MEMBER_CONF MEMBER_ROUTES OUTPUT');
}
function once(text, needle, replacement) {
  const at = text.indexOf(needle);
  if (at < 0 || text.indexOf(needle,at+needle.length) >= 0) throw Error('Ingress source changed: '+needle);
  return text.slice(0,at)+replacement+text.slice(at+needle.length);
}
let lan=await readFile(originalLan,'utf8');
lan=once(lan,'    location = /admin/ {\n        include /etc/nginx/release/family-lan-owner-v23.inc;',
`    include /workbench/private-lan.inc;
    location = /admin/ {
        include /etc/nginx/release/family-lan-owner-v23.inc;
        proxy_hide_header Content-Security-Policy;
        add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" always;
        sub_filter_once on;
        sub_filter '</head>' '<link rel="stylesheet" href="/admin/assets/unified/workbench.css"></head>';
        sub_filter '</body>' '<script type="module" src="/admin/assets/unified/shell.mjs"></script></body>';`);
lan=once(lan,'    location = /api/v1/portal/context { include /etc/nginx/release/lan-admin-headers.conf; }','');
let member=await readFile(originalMember,'utf8');
member=once(member,'location = / { return 302 /member/home/3d/; }','location = / { return 302 /member/; }');
member=once(member,'    include /etc/nginx/conf.d/home-3d-lan.inc;','');
member=once(member,'    include /etc/nginx/conf.d/home-3d.inc;','');
let routes=await readFile(originalCommon,'utf8');
const start=routes.indexOf('location = /member/assets/home-3d-nav.css {');
const end=routes.indexOf('location ^~ /member/ {',start);
if(start<0||end<0)throw Error('Member handler source changed');
routes=routes.slice(0,start)+
  'location ^~ /member/home/3d { return 404; }\n'+
  'location = /member/assets/home-3d-nav.css { return 404; }\n'+
  'location = /member/ { proxy_pass $family_gateway; }\n'+routes.slice(end);
for(const [name,value] of [['lan.conf',lan],['member.conf',member],['member-routes.inc',routes]]) {
  await writeFile(join(output,name),value,{flag:'wx'});
}
