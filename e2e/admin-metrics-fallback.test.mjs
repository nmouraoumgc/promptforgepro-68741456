import test from 'node:test';
import assert from 'node:assert/strict';
import {loadEdge} from './helpers/edgeHarness.mjs';

const env={CREEM_MODE:'live',CREEM_API_KEY:'qa-fake-key',SUPABASE_URL:'https://cwrxbxxfaemcvliasycz.supabase.co'};
const subRows=[
  {user_id:'u_exp',status:'expired',creem_subscription_id:'sub_expired',creem_customer_id:'cust_exp',current_period_end:'2020-01-01'},
  {user_id:'u_creem',status:'active',creem_subscription_id:'sub_creem',creem_customer_id:'cust_creem',current_period_end:'2099-01-01'},
];

function fakeClient({isAdmin=true}={}){
  return {auth:{getUser:async()=>({data:{user:{id:'admin-qa'}}})},
    rpc:async()=>({data:[],error:null}),
    from(table){
      if(table==='user_roles')return {select:()=>({eq:()=>({eq:()=>({maybeSingle:async()=>({data:isAdmin?{role:'admin'}:null})})})})};
      if(table==='subscriptions')return {select:async()=>({data:subRows,error:null})};
      if(table==='purchases')return {select:()=>({not:async()=>({data:[{user_id:'u_pack',creem_order_id:'ord_pack'}],error:null})})};
      throw Error('Unexpected table '+table);
    }};
}

const page=(items,page_number,total_pages)=>({items,pagination:{current_page:page_number,total_pages}});
const ok=(body)=>new Response(JSON.stringify(body),{status:200,headers:{'Content-Type':'application/json'}});
const now=Math.floor(Date.now()/1000);
const txn=(id,amount)=>({id,status:'paid',type:'invoice',subscription:'sub_creem',amount_paid:amount,currency:'EUR',created_at:now-86400});

function creemFetch({failDiscounts=false}={}){
  const calls=[]; const methods=[];
  const fetch=async(input,init={})=>{
    const url=new URL(String(input)); calls.push(url.href); methods.push(init.method??'GET');
    const p=url.pathname; const n=Number(url.searchParams.get('page_number')??1);
    if(p==='/v1/discounts/search')return failDiscounts?new Response('{}',{status:403}):ok(page([],1,1));
    if(p==='/v1/transactions/search')return ok(n===1?page([txn('t1',900),txn('t2',900)],1,2):page([txn('t3',900)],2,2));
    if(p==='/v1/subscriptions/search')return ok(page([{id:'sub_creem',status:'active',product:'prod_m',customer:'cust_creem',last_transaction:{amount_paid:900,currency:'EUR'}}],1,1));
    if(p==='/v1/products/prod_m')return ok({id:'prod_m',price:900,currency:'EUR',recurring_interval:'month'});
    return new Response('{}',{status:404});
  };
  return {fetch,calls,methods};
}

async function call(opts){
  const edge=await loadEdge('supabase/functions/admin-metrics/index.ts',{env,clientFactory:()=>fakeClient(opts),fetch:opts.fetch});
  const res=await edge(new Request('https://qa.invalid',{headers:{Authorization:'Bearer qa-test'}}));
  return {res,m:res.status===200?JSON.parse(await res.text()):null};
}

test('Creem 403 keeps DB counts, flags no_permission and answers 200',async()=>{
  const {fetch}=creemFetch({failDiscounts:true});
  const {res,m}=await call({fetch});
  assert.equal(res.status,200);
  assert.equal(m.provider_health.creem,'unavailable');
  assert.equal(m.financial_data_complete,false);
  assert.equal(m.creem_error,'no_permission');
  assert.deepEqual(m.provider_subscriptions,{creem:2,creem_active:1});
  assert.equal('paddle_data_complete' in m,false);
  assert.deepEqual(m.paying_user_ids,[]);
});

test('reads every page of transactions and links payers by subscription',async()=>{
  const {fetch,calls,methods}=creemFetch();
  const {res,m}=await call({fetch});
  assert.equal(res.status,200);
  assert.equal(m.provider_health.creem,'ok');
  assert.equal(m.financial_data_complete,true);
  assert.equal(m.creem_error,null);
  assert.equal(m.paid_txns_all_time,3);
  assert.deepEqual(m.paying_user_ids,['u_creem']);
  assert.deepEqual(m.mrr_paid,{EUR:900});
  assert.ok(calls.length>0);
  assert.ok(calls.every((u)=>u.startsWith('https://api.creem.io/v1/')));
  assert.ok(methods.every((x)=>x==='GET'));
});

test('non-admin gets 403',async()=>{
  const {fetch,calls}=creemFetch();
  const {res}=await call({fetch,isAdmin:false});
  assert.equal(res.status,403);
  assert.equal(calls.length,0);
});

test('final review: more pages than the cap is reported as incomplete',async()=>{
  const {fetch:base}=creemFetch(); let txCalls=0;
  const fetch=async(input,init)=>{const u=new URL(String(input));
    if(u.pathname==='/v1/transactions/search'){txCalls++;return ok(page([txn('t'+txCalls,900)],txCalls,25));}
    return base(input,init);};
  const {res,m}=await call({fetch});
  assert.equal(res.status,200);
  assert.equal(txCalls,20);
  assert.equal(m.financial_data_complete,false);
  assert.equal(m.creem_error,'unavailable');
});

test('final review: pagination stops at total_pages',async()=>{
  const {fetch,calls}=creemFetch();
  await call({fetch});
  assert.equal(calls.filter((u)=>u.includes('/transactions/search')).length,2);
});

test('final review: a hanging Creem answers 200 with n/d instead of timing out',async()=>{
  const fetch=(input,init={})=>new Promise((_,reject)=>{init.signal?.addEventListener('abort',()=>reject(new Error('aborted')));});
  const edge=await loadEdge('supabase/functions/admin-metrics/index.ts',{env:{...env,ADMIN_METRICS_CREEM_TIMEOUT_MS:'50'},clientFactory:()=>fakeClient(),fetch});
  // AbortSignal.timeout timers are unref'd in Node: keep the loop alive while the deadline runs
  const keep=setInterval(()=>{},10);
  const res=await edge(new Request('https://qa.invalid',{headers:{Authorization:'Bearer qa-test'}})).finally(()=>clearInterval(keep));
  assert.equal(res.status,200);
  const m=JSON.parse(await res.text());
  assert.equal(m.financial_data_complete,false);
  assert.equal(m.creem_error,'unavailable');
  assert.deepEqual(m.provider_subscriptions,{creem:2,creem_active:1});
});
