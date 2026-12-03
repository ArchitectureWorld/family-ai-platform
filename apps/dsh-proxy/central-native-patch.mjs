import {isAbsolute,resolve} from 'node:path';import {resolveAuthorizedRoute} from './route-authorization.mjs';
export function centralNativePatch({instance,nativePluginFile,admissionSocket,workspaceRead}){try{resolveAuthorizedRoute(instance,null,[],[]);}catch(e){if(e.message!=='DSH_ROUTE_UNCONFIGURED')throw e;}if(![[32581,32591],[32582,32592]].some(([n,p])=>instance.nativePort===n&&instance.proxyPort===p))throw Error('CENTRAL_PATCH_DENIED');for(const p of [nativePluginFile,admissionSocket])if(typeof p!=='string'||!isAbsolute(p)||resolve(p)!==p)throw Error('CENTRAL_PATCH_DENIED');if(workspaceRead!==undefined){if(!workspaceRead||Object.keys(workspaceRead).sort().join()!=='authoritySocket,maxSteps,pluginFile,workspace'||!Number.isInteger(workspaceRead.maxSteps)||workspaceRead.maxSteps<2||workspaceRead.maxSteps>8)throw Error('CENTRAL_PATCH_DENIED');for(const p of [workspaceRead.pluginFile,workspaceRead.workspace,workspaceRead.authoritySocket])if(typeof p!=='string'||!isAbsolute(p)||resolve(p)!==p)throw Error('CENTRAL_PATCH_DENIED');}return `- id: llm-pi-ai
  config:
    providers:
      family-sensenova:
        apiKeyEnv: CENTRAL_DSH_PROXY_TOKEN
        api: openai-completions
        baseURL: http://127.0.0.1:${instance.proxyPort}/v1
        retryPolicy:
          mode: normal
          maxRetries: 0
        models:
          - id: sensenova-6.8-flash-lite
            name: Family SenseNova ${workspaceRead?"bounded workspace read":"text-only"}
            contextWindow: 32768
- insert:
    - id: family-native-admission
      name: ${JSON.stringify(nativePluginFile)}
      config:
        socketPath: ${JSON.stringify(admissionSocket)}
        proxyOrigin: http://127.0.0.1:${instance.proxyPort}
${workspaceRead?`        maxSteps: ${workspaceRead.maxSteps}
    - id: family-workspace-tools
      name: ${JSON.stringify(workspaceRead.pluginFile)}
      config:
        workspace: ${JSON.stringify(workspaceRead.workspace)}
        authoritySocket: ${JSON.stringify(workspaceRead.authoritySocket)}
`:''}`;}
