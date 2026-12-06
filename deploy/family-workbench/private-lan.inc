# Include only inside the existing trusted Family LAN TLS server.
location ^~ /admin/assets/unified/ {
    allow 192.168.110.0/24;
    deny all;
    alias /workbench/chrome/;
    types { application/javascript mjs; text/css css; }
    add_header X-Content-Type-Options nosniff always;
    add_header Cache-Control "private, no-cache" always;
}

location = /family/personal/ { return 302 /member/; }
location = /member { return 302 /member/; }
location = /member/ {
    include /workbench/personal-proxy.inc;
    # This is a same-origin embedding on the enrolled LAN host only.
    proxy_hide_header Content-Security-Policy;
    proxy_hide_header X-Frame-Options;
    add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'" always;
    add_header X-Frame-Options SAMEORIGIN always;
    sub_filter_once on;
    sub_filter '</head>' '<link rel="stylesheet" href="/admin/assets/unified/workbench.css"></head>';
    sub_filter '<html lang="zh-CN">' '<html lang="zh-CN" class="family-personal-embedded">';
}
location ^~ /member/home/3d { return 404; }
location ^~ /member/assets/ { include /workbench/personal-proxy.inc; }
location = /api/v1/portal/context { include /workbench/personal-proxy.inc; }
location ^~ /api/v1/attachments/ {
    client_max_body_size 8m;
    include /workbench/personal-proxy.inc;
}
location ~ ^/api/v1/(?:web-entry|chat|personal-chats|conversations|events|sync|threads|work-conversations|me)(?:/|$) {
    include /workbench/personal-proxy.inc;
}

location = /_family_unified_admin_context {
    internal;
    include /etc/nginx/release/family-lan-owner-v23.inc;
    proxy_method GET;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_pass http://unix:/etc/nginx/release/family-lan-owner-v23/management.sock:/api/v1/portal/context;
}
location = /admin/home/3d { return 302 /admin/home/3d/; }
location @family_home_unavailable { return 403; }
location ^~ /admin/home/3d/ {
    error_page 401 403 = @family_home_unavailable;
    allow 192.168.110.0/24;
    deny all;
    auth_request /_family_unified_admin_context;
    alias /workbench/home/;
    index index.html;
    autoindex off;
    gzip_static on;
    gzip_vary on;
    limit_except GET { deny all; }
    types { text/html html; text/css css; application/javascript js mjs; model/gltf-binary glb; }
    add_header Cache-Control "private, no-cache" always;
    add_header Vary Cookie always;
    add_header X-Content-Type-Options nosniff always;
    add_header X-Frame-Options SAMEORIGIN always;
    add_header Content-Security-Policy "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' blob:; img-src 'self' blob: data:; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'" always;
}
