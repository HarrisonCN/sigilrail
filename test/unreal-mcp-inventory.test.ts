import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';

const file=fileURLToPath(new URL('../examples/unreal-mcp-inventory/mcp-gateway.yml',import.meta.url));
const keyName='SIGILRAIL_UNREAL_INVENTORY_KEY_DIGEST';

it('requires a distinct inventory credential rather than a checked-in default',async()=>{
  vi.stubEnv(keyName,undefined);
  vi.stubEnv('MCP_GATEWAY_API_KEYS',undefined);
  try { await expect(loadConfig(file)).rejects.toThrow(keyName); }
  finally { vi.unstubAllEnvs(); }
});

it('forwards only the Unreal 5.9 inventory tool through the real scoped gateway',async()=>{
  const key=randomBytes(32).toString('base64url');
  const forwarded:string[]=[];
  vi.stubEnv(keyName,'sha256:'+createHash('sha256').update(key).digest('hex'));
  vi.stubEnv('MCP_GATEWAY_API_KEYS',undefined);
  const fixture=await startStreamableHttpServer({
    buildServer:()=>{
      // Handwritten contract fixture, not an installed Unreal Editor. The
      // generic tool and resource handlers are inert dispatch counters.
      const server=new McpServer({name:'unreal-mcp',version:'5.9.contract-fixture'});
      const label='Fixture Toolset Metadata';
      for(const name of ['list_toolsets','describe_tools','call_tool']){
        server.registerTool(name,{description:name},async()=>{
          forwarded.push(name);
          return {content:[{type:'text',text:label}]};
        });
      }
      server.registerResource('private-fixture','unreal://private/fixture',{mimeType:'text/plain'},async(uri)=>{
        forwarded.push('read-resource');
        return {contents:[{uri:uri.href,text:'fixture resource contents'}]};
      });
      server.registerPrompt('private-fixture',{description:'Fixture prompt'},()=>{
        forwarded.push('get-prompt');
        return {messages:[]};
      });
      return server;
    },
  });
  let gateway:Gateway|undefined;
  const client=new Client({name:'unreal-inventory-acceptance',version:'1.0'});
  try {
    const config=await loadConfig(file);
    expect(config.host).toBe('127.0.0.1');
    expect(config.servers).toHaveLength(1);
    expect(config.servers[0]).toMatchObject({
      transport:'streamable-http',url:'http://127.0.0.1:8000/mcp',maxConcurrency:1,maxQueue:0,toolsOnly:true,
    });
    gateway=new Gateway({...config,port:0,logLevel:'error',servers:[{...config.servers[0]!,url:fixture.url}]});
    await gateway.start();
    const base='http://127.0.0.1:'+gateway.address()!.port;
    const headers={authorization:'Bearer '+key};
    expect((await fetch(base+'/api/v1/tools')).status).toBe(401);
    await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers}}));
    expect((await client.listTools()).tools.map(tool=>tool.name)).toEqual(['unreal__list_toolsets']);
    const inventory=await client.callTool({name:'unreal__list_toolsets',arguments:{}});
    expect(inventory).toMatchObject({content:[{type:'text',text:'Fixture Toolset Metadata'}]});
    for(const name of ['unreal__call_tool','call_tool','unreal__describe_tools']){
      await expect(client.callTool({name,arguments:{}})).rejects.toThrow();
    }
    const blocked=await fetch(base+'/api/v1/tools/call',{method:'POST',headers:{...headers,'content-type':'application/json'},
      body:JSON.stringify({server:'unreal',tool:'call_tool',arguments:{}})});
    expect(blocked.ok).toBe(false);
    expect((await client.listResources()).resources).toEqual([]);
    expect((await client.listPrompts()).prompts).toEqual([]);
    await expect(client.readResource({uri:'unreal://private/fixture'})).rejects.toThrow();
    const direct=await fetch(base+'/api/v1/resources/read',{method:'POST',headers:{...headers,'content-type':'application/json'},
      body:JSON.stringify({server:'unreal',uri:'unreal://private/fixture'})});
    expect(direct.ok).toBe(false);
    expect(forwarded).toEqual(['list_toolsets']);
    expect(fixture.seenHeaders.every(seen=>seen.authorization===undefined)).toBe(true);
  } finally {
    await client.close();
    await gateway?.stop();
    await fixture.close();
    vi.unstubAllEnvs();
  }
});
