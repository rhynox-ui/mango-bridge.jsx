// Tests MangoAirdrop.sol on a local fork of Core (hardhat node, chain 1116, port 8545):
//   node contracts/airdrop/test.mjs
// TOK is a token still on memeko's bonding curve, so its transfers are tested too.
import * as V from "viem";
import fs from "node:fs";
import { leafOf, merkleTree, packList } from "../../src/airdrop.js";
const at = (p) => new URL(p, import.meta.url);
const {abi,bytecode}=JSON.parse(fs.readFileSync(at("../../src/airdropContract.json")));const L=JSON.parse(fs.readFileSync(at("../../src/airdropList.json"))).wallets;
const t=V.http('http://127.0.0.1:8545',{timeout:60000});const c=V.createTestClient({mode:'hardhat',transport:t}).extend(V.publicActions).extend(V.walletActions);
const TOK='0x66d336e352d78867e4a4b611f148a9645bc397c6';const O='0x7215b29119821a4973594023bb17294a78180666',P='0x4e59b44847b379578588920cA78FbF26c0B4956C',CURVE='0x8692374f762a228f14c9d8fe83cbfc25262ac0b1';
const erc=V.parseAbi(['function transfer(address,uint256) returns(bool)','function balanceOf(address) view returns(uint256)']);let n=0;const ok=(x,m)=>{if(!x)throw new Error('FAIL '+m);n++;console.log('ok',m)};
const as=async a=>{await c.impersonateAccount({address:a});await c.setBalance({address:a,value:10n**21n})};
const tx=async(from,to,data)=>{const h=await c.sendTransaction({account:from,to,data,chain:null,gas:45000000n});const r=await c.waitForTransactionReceipt({hash:h});if(r.status!=='success')throw new Error('reverted');return r};
const init=V.encodeDeployData({abi,bytecode,args:[O]});/* another salt than the real one, which may already be deployed */const salt=V.keccak256(V.toHex('mango-airdrop-test'));const D=V.getContractAddress({opcode:'CREATE2',from:P,salt,bytecode:init});
const w=(from,f,args=[])=>tx(from,D,V.encodeFunctionData({abi,functionName:f,args}));const rd=(f,args=[])=>c.readContract({address:D,abi,functionName:f,args});
const no=async(from,f,args,err)=>{try{await c.simulateContract({account:from,address:D,abi,functionName:f,args});}catch(e){const g=e.walk(x=>x.data?.errorName)?.data?.errorName;return ok(g===err,`${f} refused: ${g}`)}throw new Error('FAIL allowed '+f)};
const X='0x70997970C51812dc3A010C7d01b50e0d17dc79C8';for(const a of [O,X,CURVE,L[0],L[1],L[2]])await as(a);
const E=V.parseEther;let r=await tx(X,P,V.concat([salt,init]));ok(await c.getCode({address:D}),'deployed at predicted '+D+' gas '+r.gasUsed);ok((await rd('owner')).toLowerCase()===O,'owner is admin even when a stranger deploys');
// The whole list after `rows` are added to `m`, as setList takes it.
const m=new Map();const set=(rows)=>{for(const [wl,am] of rows)m.set(wl.toLowerCase(),am);const t=merkleTree(m);return [t.root,t.total,packList(rows.map(([wallet,amount])=>({wallet,amount})))]};
const cl=(a)=>[m.get(a.toLowerCase())??E('7500'),merkleTree(m).proof(a.toLowerCase())??[]];
const S0=[V.keccak256('0x01'),1n,V.pad('0x01')];
await no(X,'setList',S0,'OwnableUnauthorizedAccount');await no(X,'setToken',[TOK],'OwnableUnauthorizedAccount');await no(X,'setOpen',[true],'OwnableUnauthorizedAccount');await no(X,'withdraw',[TOK,1n],'OwnableUnauthorizedAccount');await no(X,'transferOwnership',[X],'OwnableUnauthorizedAccount');await no(X,'acceptOwnership',[],'OwnableUnauthorizedAccount');
await no(O,'setList',[V.zeroHash,1n,V.pad('0x01')],'BadList');await no(O,'setList',[S0[0],1n,'0x'],'BadList');await no(O,'setList',[S0[0],1n,'0x0102'],'BadList');await no(O,'renounceOwnership',[],'NotSupported');
r=await w(O,'setList',set(L.map(a=>[a,E('7500')])));console.log('whole list gas',r.gasUsed);ok(r.gasUsed*306n/100n*75n<9n*10n**8n,'one transaction, under the 1 CORE fee cap even with triple gas');
ok(await rd('unclaimed')===E('7500')*BigInt(L.length),'2,827,500 to claim');ok(await rd('listData')===packList(L.map(wallet=>({wallet,amount:E('7500')}))),'published list reads back exactly');
await no(L[0],'claim',cl(L[0]),'ClaimsAreClosed');await no(O,'setOpen',[true],'NoToken');await no(O,'setToken',[X],'BadAddress');await w(O,'setToken',[TOK]);await no(O,'setOpen',[true],'NotEnoughTokens');
await tx(CURVE,TOK,V.encodeFunctionData({abi:erc,functionName:'transfer',args:[O,E('2900000')]}));await tx(O,TOK,V.encodeFunctionData({abi:erc,functionName:'transfer',args:[D,E('2827500')]}));
const bal=a=>c.readContract({address:TOK,abi:erc,functionName:'balanceOf',args:[a]});ok(await bal(D)===E('2827500'),'deposit of a memeko bonding token arrives whole');
await w(O,'setOpen',[true]);const b0=await bal(L[0]);r=await w(L[0],'claim',cl(L[0]));ok(await bal(L[0])-b0===E('7500'),'claim pays 7,500 exactly, gas '+r.gasUsed);
await no(L[0],'claim',cl(L[0]),'AlreadyClaimed');await no(X,'claim',[E('7500'),cl(L[1])[1]],'BadProof');await no(L[1],'claim',[E('7501'),cl(L[1])[1]],'BadProof');await no(L[1],'claim',[E('7500'),[]],'BadProof');
{const t=merkleTree(m);const every=await Promise.all(L.slice(1).map(a=>c.simulateContract({account:a,address:D,abi,functionName:'claim',args:[E('7500'),t.proof(a)]}).then(()=>1,()=>0)));ok(every.every(Boolean),`each of the other ${every.length} wallets can claim`)}
await no(O,'withdraw',[TOK,1n],'ClaimsAreOpen');await no(O,'setToken',[TOK],'ClaimsAreOpen');{const keep=new Map(m);await no(O,'setList',set([[X,1n]]),'NotEnoughTokens');m.clear();for(const e of keep)m.set(...e)}
const old=cl(L[1]);await w(O,'setList',set([[L[1],E('5000')],[X,E('2500')]]));const bx=await bal(X);await w(X,'claim',cl(X));ok(await bal(X)-bx===E('2500'),'a wallet added while open can claim');await no(L[1],'claim',old,'BadProof');
await no(L[0],'claim',cl(L[0]),'AlreadyClaimed');
await w(O,'setList',set([[L[2],0n]]));await no(L[2],'claim',old,'BadProof');ok(await rd('unclaimed')===E('2827500')-E('7500')-E('2500')-E('7500')-0n,'total follows the changes');
ok((await rd('claimedOf',[[L[0],L[1],X]])).join()==='true,false,true','who claimed');
await w(O,'setOpen',[false]);await no(L[1],'claim',cl(L[1]),'ClaimsAreClosed');await no(O,'setToken',[TOK],'ClaimsStarted');await no(O,'setList',[S0[0],1n,S0[2]],'BadList');const o0=await bal(O);await w(O,'withdraw',[TOK,await bal(D)]);ok(await bal(D)===0n&&await bal(O)-o0===E('2827500')-E('10000'),'withdraw after closing');
await w(O,'transferOwnership',[X]);ok((await rd('owner')).toLowerCase()===O,'offer alone changes nothing');await w(X,'acceptOwnership');ok(await rd('owner')===X,'accepted');
console.log(n,'passed')
