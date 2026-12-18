import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hybridKeygen } from '../src/security/pq.js';
import { exportModelPolicyProposal, modelPolicyBaseDigest } from '../src/security/model-policy-proposal-format.js';
import { signModelPolicyProposal, verifyModelPolicyApproval } from '../src/security/model-policy-proposal.js';

function draft() {
  const now=Date.now(), deploymentId=randomUUID();
  const keys=hybridKeygen('ml-dsa-65','native');
  const authority={deploymentId,authorityId:'deployment-signers',keyId:'review-key-v1',keyVersion:1,publicKey:keys.publicKey};
  return {now,authority,privateKey:keys.privateKey,...exportModelPolicyProposal({
    deploymentId,manager:'key:discovery-reviewer',configurationGeneration:13,groups:[{
      provider:'openai',revision:randomUUID(),viewId:randomUUID(),observedAt:now-50,models:['exact-unconfigured-model'],
      policyDigest:modelPolicyBaseDigest('openai',{models:['current-model'],clientIds:['key:caller']}),
    }],
  },now)};
}

describe('offline Model Hub policy review evidence',()=>{
  it('binds the deployment, digest, exact aliases, dedicated hybrid signer and signer epoch',()=>{
    const f=draft();
    const evidence=signModelPolicyProposal(f.proposal,f.proposalDigest,f.authority,f.privateKey,f.now);
    expect(verifyModelPolicyApproval(f.proposal,f.proposalDigest,f.authority,evidence,f.now)).toMatchObject({
      status:'signature-verified-only',authorizationChanged:false,
    });
    for(const override of [{deploymentId:randomUUID()}, {keyVersion:2}, {keyId:'another-review-key'}]) {
      expect(()=>verifyModelPolicyApproval(f.proposal,f.proposalDigest,{...f.authority,...override},evidence,f.now)).toThrow();
    }
    const changed=structuredClone(f.proposal);
    changed.groups[0]!.models=['another-ID'];
    expect(()=>verifyModelPolicyApproval(changed,f.proposalDigest,f.authority,evidence,f.now)).toThrow();
    const other=hybridKeygen('ml-dsa-65','native');
    expect(()=>signModelPolicyProposal(f.proposal,f.proposalDigest,f.authority,other.privateKey,f.now)).toThrow();
    expect(()=>signModelPolicyProposal(f.proposal,'0'.repeat(64),f.authority,f.privateKey,f.now)).toThrow();
    expect(()=>signModelPolicyProposal(f.proposal,f.proposalDigest,f.authority,f.privateKey,f.now+300001)).toThrow();
    expect(()=>verifyModelPolicyApproval(f.proposal,f.proposalDigest,f.authority,
      {...evidence,signature:{...evidence.signature,mldsa:'A'.repeat(4412)}},f.now)).toThrow();
    expect(()=>verifyModelPolicyApproval(f.proposal,f.proposalDigest,f.authority,
      {...evidence,signature:{...evidence.signature,ed25519:'A'.repeat(88)}},f.now)).toThrow();
  });

  it.skipIf(process.platform==='win32')('signs and verifies through the offline CLI, refusing a non-private signing key',()=>{
    const f=draft(), dir=mkdtempSync(join(tmpdir(),'model-review-cli-'));
    try {
      const file=(name:string,value:unknown)=>{
        const path=join(dir,name);
        writeFileSync(path,JSON.stringify(value),{mode:0o600,flag:'wx'});
        return path;
      };
      const key=file('fixture-signing-key.json',f.privateKey);
      const common=['--proposal',file('proposal.json',f.proposal),'--expect-digest',f.proposalDigest,'--authority',file('authority.json',f.authority)];
      const cli=(command:string,flags:string[])=>spawnSync(process.execPath,['--import','tsx','src/cli.ts',command,...common,...flags],
        {encoding:'utf8',timeout:30_000});
      const signed=cli('approve-model-policy-proposal',['--signing-key',key]);
      expect(signed.status).toBe(0);
      const verified=cli('verify-model-policy-approval',['--approval',file('approval.json',JSON.parse(signed.stdout))]);
      expect(verified.status).toBe(0);
      expect(JSON.parse(verified.stdout)).toEqual({status:'signature-verified-only',authorizationChanged:false,proposalDigest:f.proposalDigest});
      chmodSync(key,0o644);
      const denied=cli('approve-model-policy-proposal',['--signing-key',key]);
      expect(denied.status).toBe(1);
      expect(denied.stdout).toBe('');
    } finally { rmSync(dir,{recursive:true,force:true}); }
  },60_000);
});
