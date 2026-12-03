const fail=()=>{throw Error('MEMBER_CREDENTIAL_UNAVAILABLE');};
export function parseOpenAIKey(text){let value,count=0;for(const line of text.split(/\r?\n/)){if(!line.trim()||line.trimStart().startsWith('#'))continue;if(!line.includes('OPENAI_API_KEY'))continue;const m=/^OPENAI_API_KEY=(.*)$/.exec(line);if(!m)fail();count++;value=m[1];if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1);if(!/^[A-Za-z0-9_.:/+=-]{8,4096}$/.test(value))fail();}if(count!==1)fail();return value;}
// Legacy implicit Hermes source is disabled. No filesystem access occurs.
export async function loadMemberKey(){throw Error('DSH_ROUTE_UNCONFIGURED');}
