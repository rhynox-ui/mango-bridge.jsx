// Tests MangoAirdrop.sol on a local fork of Core (hardhat node, chain 1116, port 8545):
//   node contracts/airdrop/test.mjs
// TOK is a token still on memeko's bonding curve, so its transfers are tested too.
import * as V from "viem";
import fs from "node:fs";
const at = (p) => new URL(p, import.meta.url);
const {abi,bytecode}=JSON.parse(fs.readFileSync(at("../../src/airdropContract.json")));const L=JSON.parse(fs.readFileSync(at("../../src/airdropList.json"))).wallets;
const t=V.http('http://127.0.0.1:8545',{timeout:60000});const c=V.createTestClient({mode:'hardhat',transport:t}).extend(V.publicActions).extend(V.walletActions);
const TOK='0x66d336e352d78867e4a4b611f148a9645bc397c6';const O='0x7215b29119821a4973594023bb17294a78180666',P='0x4e59b44847b379578588920cA78FbF26c0B4956C',CURVE='0x8692374f762a228f14c9d8fe83cbfc25262ac0b1';
const erc=V.parseAbi(['function transfer(address,uint256) returns(bool)','function balanceOf(address) view returns(uint256)']);let n=0;const ok=(x,m)=>{if(!x)throw new Error('FAIL '+m);n++;console.log('ok',m)};
const as=async a=>{await c.impersonateAccount({address:a});await c.setBalance({address:a,value:10n**21n})};
const tx=async(from,to,data)=>{const h=await c.sendTransaction({account:from,to,data,chain:null,gas:45000000n});const r=await c.waitForTransactionReceipt({hash:h});if(r.status!=='success')throw new Error('reverted');return r};
const init=V.encodeDeployData({abi,bytecode,args:[O]});const salt=V.keccak256(V.toHex('mango-airdrop-1'));const D=V.getContractAddress({opcode:'CREATE2',from:P,salt,bytecode:init});
const w=(from,f,args=[])=>tx(from,D,V.encodeFunctionData({abi,functionName:f,args}));const rd=(f,args=[])=>c.readContract({address:D,abi,functionName:f,args});
const no=async(from,f,args,err)=>{try{await c.simulateContract({account:from,address:D,abi,functionName:f,args});}catch(e){const g=e.walk(x=>x.data?.errorName)?.data?.errorName;return ok(g===err,`${f} refused: ${g}`)}throw new Error('FAIL allowed '+f)};
const X='0x70997970C51812dc3A010C7d01b50e0d17dc79C8';for(const a of [O,X,CURVE,L[0],L[1],L[2]])await as(a);
const E=V.parseEther;let r=await tx(X,P,V.concat([salt,init]));ok(await c.getCode({address:D}),'deployed at predicted '+D+' gas '+r.gasUsed);ok((await rd('owner')).toLowerCase()===O,'owner is admin even when a stranger deploys');
await no(X,'setAllocations',[[X],[1n]],'NotOwner');await no(X,'setToken',[TOK],'NotOwner');await no(X,'setOpen',[true],'NotOwner');await no(X,'withdraw',[TOK,1n],'NotOwner');await no(X,'transferOwnership',[X],'NotOwner');await no(X,'acceptOwnership',[],'NotOwner');
for(let i=0;i<L.length;i+=190){r=await w(O,'setAllocations',[L.slice(i,i+190),[E('7500')]]);console.log('batch gas',r.gasUsed)}
ok(await rd('unclaimed')===E('7500')*BigInt(L.length)&&await rd('walletCount')===BigInt(L.length),'377 wallets, 2,827,500');
await w(O,'setAllocations',[L.slice(0,5),[E('7500')]]);ok(await rd('unclaimed')===E('2827500'),'same wallets again change nothing');
const [a1,a2]=await rd('list',[300n,200n]);ok(a1.length===77&&a2[0]===E('7500'),'list paging');ok((await rd('list',[900n,10n]))[0].length===0,'list past end');
await no(L[0],'claim',[],'ClaimsAreClosed');await no(O,'setOpen',[true],'NoToken');await no(O,'setToken',[X],'BadAddress');await w(O,'setToken',[TOK]);await no(O,'setOpen',[true],'NotEnoughTokens');
await tx(CURVE,TOK,V.encodeFunctionData({abi:erc,functionName:'transfer',args:[O,E('2900000')]}));await tx(O,TOK,V.encodeFunctionData({abi:erc,functionName:'transfer',args:[D,E('2827500')]}));
const bal=a=>c.readContract({address:TOK,abi:erc,functionName:'balanceOf',args:[a]});ok(await bal(D)===E('2827500'),'deposit of a memeko bonding token arrives whole');
await w(O,'setOpen',[true]);const b0=await bal(L[0]);r=await w(L[0],'claim');ok(await bal(L[0])-b0===E('7500'),'claim pays 7,500 exactly, gas '+r.gasUsed);
await no(L[0],'claim',[],'AlreadyClaimed');await no(X,'claim',[],'NothingToClaim');await no(O,'withdraw',[TOK,1n],'ClaimsAreOpen');await no(O,'setToken',[TOK],'ClaimsAreOpen');await no(O,'setAllocations',[[X],[1n]],'NotEnoughTokens');
await w(O,'setAllocations',[[L[1],X],[E('5000'),E('2500')]]);const bx=await bal(X);await w(X,'claim');ok(await bal(X)-bx===E('2500'),'moved allocation while open');
await w(O,'setAllocations',[[L[0]],[E('9')]]);ok((await rd('entries',[L[0]]))[0]===E('7500'),'claimed wallet can not be changed');
await w(O,'setAllocations',[[L[2]],[0n]]);await no(L[2],'claim',[],'NothingToClaim');
await w(O,'setOpen',[false]);await no(L[1],'claim',[],'ClaimsAreClosed');await no(O,'setToken',[TOK],'ClaimsStarted');const o0=await bal(O);await w(O,'withdraw',[TOK,await bal(D)]);ok(await bal(D)===0n&&await bal(O)-o0===E('2827500')-E('10000'),'withdraw after closing');
await no(O,'setAllocations',[[],[1n]],'BadList');await no(O,'setAllocations',[[X,X],[1n,2n,3n]],'BadList');await w(O,'transferOwnership',[X]);ok((await rd('owner')).toLowerCase()===O,'offer alone changes nothing');await w(X,'acceptOwnership');ok(await rd('owner')===X,'accepted');
console.log(n,'passed')
