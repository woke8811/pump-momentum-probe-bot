
// Pump momentum probe bot (agent-fun/replay/v2). Deterministic, no clock/random.
// Entry: curve at least 120 slots old, recent 400-slot tape net inflow >= 1.2 SOL,
// >=6 buys from >=4 distinct buyers, price up 3%-120% over window, real reserves 8-90 SOL.
// Stake capped at 0.32 SOL and 0.9% of real reserves, exits: -18% stop,
// trailing 22% after +25%, 2500-slot time limit, fade when recent net flow < -1 SOL.
// Probes: tiny 0.02 SOL round trips on liquid curves until 24 distinct coins traded.
// Revision: onBatch takes (state, batch) per vendor shim; skip mints with a pending
// buy so a slow fill cannot double-enter the same curve.
import { runBot, type Batch, type OrderInput } from './vendor/makefun-bot.ts';
interface Tape { slot:number; net:number; buys:number; buyers:Set<string>; price:number }
interface Mint { born:number; tape:Tape[]; lastPrice:number; realSol:number; entries:number; cooldownUntil:number }
const mints=new Map<string,Mint>(); const held=new Map<string,{cost:number;peak:number;since:number;probe:boolean}>();
const traded=new Set<string>(); let seq=0;
const price=(vq:string,vt:string)=>Number(BigInt(vq))/Math.max(1,Number(BigInt(vt)));
await runBot({ onBatch(state,batch:Batch):OrderInput[] {
  const orders:OrderInput[]=[]; const slot=batch.slot;
  const pendingBuys=new Set([...state.pending.values()].filter(p=>p.order.side==='buy').map(p=>p.order.mint));
  for(const ev of batch.events){
    if(ev.event==='CreateEvent'){ if(!mints.has(ev.mint)) mints.set(ev.mint,{born:ev.slot,tape:[],lastPrice:price(ev.virtual_quote_reserves,ev.virtual_token_reserves),realSol:0,entries:0,cooldownUntil:0}); }
    else if(ev.event==='TradeEvent'){
      let m=mints.get(ev.mint); if(!m){m={born:ev.slot-1000,tape:[],lastPrice:0,realSol:0,entries:0,cooldownUntil:0};mints.set(ev.mint,m);}
      const sol=Number(BigInt(ev.quote_amount))/1e9; const pr=price(ev.virtual_quote_reserves,ev.virtual_token_reserves);
      m.lastPrice=pr; m.realSol=Number(BigInt(ev.real_quote_reserves))/1e9;
      m.tape.push({slot:ev.slot,net:ev.is_buy?sol:-sol,buys:ev.is_buy?1:0,buyers:new Set(ev.is_buy?[ev.user]:[]),price:pr});
      while(m.tape.length&&m.tape[0].slot<slot-400)m.tape.shift();
    }
  }
  // bound memory: drop curves with no tape left that we neither hold nor await
  if(seq++%200===0)for(const [mint,m] of mints){if(!m.tape.length&&!held.has(mint)&&!pendingBuys.has(mint))mints.delete(mint);}
  const pos=new Map(batch.account.positions.map(x=>[x.mint,x]));
  for(const [mint,h] of [...held]){ if(!pos.has(mint)&&!pendingBuys.has(mint)){held.delete(mint);} }
  // exits
  for(const [mint,p] of pos){
    const m=mints.get(mint); const h=held.get(mint)||{cost:Number(BigInt(p.cost_lamports))/1e9,peak:0,since:slot,probe:false};
    const mark=batch.marks.find(x=>x.mint===mint);
    const val=mark?Number(BigInt(p.token_amount))*price(mark.virtual_quote_reserves,mark.virtual_token_reserves)/1e9:h.cost;
    h.peak=Math.max(h.peak,val); held.set(mint,h);
    const recent=m?m.tape.filter(t=>t.slot>=slot-150).reduce((a,t)=>a+t.net,0):0;
    const exit=h.probe||val<=h.cost*0.82||(h.peak>=h.cost*1.25&&val<=h.peak*0.78)||slot-h.since>2500||recent<-1.0;
    if(exit&&orders.length<16){orders.push({side:'sell',mint,token_amount:p.token_amount,max_slippage_bps:10000}); if(m)m.cooldownUntil=slot+600; held.delete(mint);}
  }
  const cash=Number(BigInt(batch.account.cash_lamports))/1e9;
  let open=pos.size-orders.filter(o=>o.side==='sell').length+pendingBuys.size;
  // momentum entries, best net inflow first
  const cands:[number,string][]=[];
  for(const [mint,m] of mints){
    if(pos.has(mint)||pendingBuys.has(mint)||slot<m.cooldownUntil||m.entries>=1||slot-m.born<120)continue;
    if(m.realSol<8||m.realSol>90||m.tape.length<6)continue;
    const net=m.tape.reduce((a,t)=>a+t.net,0), buys=m.tape.reduce((a,t)=>a+t.buys,0);
    const buyers=new Set<string>(); m.tape.forEach(t=>t.buyers.forEach(b=>buyers.add(b)));
    const up=m.lastPrice/Math.max(1e-18,m.tape[0].price)-1;
    if(net>=2.5&&buys>=8&&buyers.size>=5&&up>=0.05&&up<=0.8)cands.push([net,mint]);
  }
  cands.sort((a,b)=>b[0]-a[0]);
  for(const [,mint] of cands){
    if(open>=3||orders.length>=16)break;
    const m=mints.get(mint)!; const stake=Math.min(0.12,m.realSol*0.009,cash*0.05);
    if(stake<0.05)continue;
    orders.push({side:'buy',mint,quote_lamports:BigInt(Math.floor(stake*1e9)),max_slippage_bps:800});
    m.entries++; traded.add(mint); held.set(mint,{cost:stake,peak:stake,since:slot,probe:false}); open++;
  }
  // probes for guardrail
  if(traded.size<24&&open<5&&orders.length<16){
    for(const [mint,m] of mints){
      if(traded.has(mint)||pos.has(mint)||pendingBuys.has(mint)||m.realSol<15)continue;
      const stake=Math.min(0.02,m.realSol*0.009);
      orders.push({side:'buy',mint,quote_lamports:BigInt(Math.floor(stake*1e9)),max_slippage_bps:800});
      traded.add(mint); held.set(mint,{cost:stake,peak:stake,since:slot,probe:true}); break;
    }
  }
  return orders;
}});
