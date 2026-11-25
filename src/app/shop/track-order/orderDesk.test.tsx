import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

async function checkOrderDesk(contents: string) {
  const bundled = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        const assert = require('node:assert/strict');
        const { JSDOM } = require('jsdom');
        const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
          url: 'https://shop.example.test/shop/track-order', pretendToBeVisual: true,
        });
        globalThis.window = dom.window;
        globalThis.document = dom.window.document;
        for (const name of ['HTMLElement','HTMLInputElement','HTMLSelectElement','HTMLFormElement','Element','Node','Event','CustomEvent'])
          globalThis[name] = dom.window[name];
        Object.defineProperty(globalThis, 'navigator', {value:dom.window.navigator, configurable:true});
        globalThis.IS_REACT_ACT_ENVIRONMENT = true;
        const React = require('react');
        const { act } = React;
        const { createRoot } = require('react-dom/client');
        const { useAuthStore } = require('@/stores/authStore');
        const { advanceAuthGeneration } = require('@/lib/auth/session-generation');
        const { default: OrderDesk } = require('./src/app/shop/track-order/_components/OrderDesk');
        const root = createRoot(document.getElementById('app'));
        const endpoint = '/next-api/shop/order-tracking';
        const calls = [];
        const response = (data,status=200) => Response.json(data,{status});
        const none = {ok:true,access:'none',viewerKey:'anonymous',expiresAt:null,email:null,orders:[],nextCursor:null};
        const order = (token='fixture-order',title='Private fixture tee',extra={}) => ({
          orderToken:token,reference:'ORD-'+token,createdAt:'2026-11-22T10:00:00.000Z',
          displayDate:'2026-11-22T10:05:00.000Z',dateLabel:'Paid',status:'Waiting for preparation',
          needsReview:false,refunded:false,paidAmount:'$35.00',expectedAmount:'$35.00',shippingAmount:'$5.00',
          receiptAvailable:true,detailsAvailable:true,detailsSource:'purchase_snapshot',
          lines:[{id:'line-1',title,quantity:1,options:'Size: M',image:null,unitAmount:'$30.00',lineAmount:'$30.00'}],
          customerName:'Fixture Buyer',updatedAt:'2026-11-23T11:00:00.000Z',paymentReceived:true,
          orderReceived:true,postPurchaseStage:'awaiting_preparation',fulfillmentCheckedAt:null,
          fulfillmentOnHold:false,packages:[],...extra,
        });
        const list = (orders,access='email',extra={}) => ({
          ok:true,access,viewerKey:access==='account'?'account:owner-a':'email:fixture-grant',
          expiresAt:Date.now()+600000,email:access==='email'?'buyer@example.test':null,orders,nextCursor:null,...extra,
        });
        const detail = (order,extra={}) => ({
          ok:true,expiresAt:Date.now()+600000,order,updates:[],unavailable:false,...extra,
        });
        let request = async () => response(none);
        globalThis.fetch = async (input,init={}) => {
          const url = new URL(String(input),'https://shop.example.test');
          assert.equal(url.origin,'https://shop.example.test','UI tests cannot contact another origin');
          assert.ok(url.pathname===endpoint || url.pathname.startsWith(endpoint+'/'),'Unexpected live request: '+url.pathname);
          assert.equal(init.credentials,'same-origin');
          assert.equal(init.cache,'no-store');
          const call = {url,method:init.method??'GET',body:init.body?JSON.parse(init.body):undefined,signal:init.signal};
          calls.push(call);
          return request(call);
        };
        const settle = () => new Promise(resolve=>setTimeout(resolve,10));
        const mount = async () => act(async()=>{root.render(<OrderDesk />);await settle();});
        const click = async label => {
          const element=[...document.querySelectorAll('button')].find(button=>button.textContent.trim()===label);
          assert.ok(element,'Missing button: '+label);
          await act(async()=>{element.click();await settle();});
        };
        const fill = async (id,value) => act(async()=>{
          const input=document.getElementById(id);assert.ok(input,'Missing input '+id);
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set.call(input,value);
          input.dispatchEvent(new window.Event('input',{bubbles:true}));await settle();
        });
        const submit = async () => act(async()=>{
          const form=document.querySelector('form');assert.ok(form);
          form.dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}));await settle();
        });
        const open = async title => {
          const element=[...document.querySelectorAll('button')].find(button=>button.textContent.includes(title));
          assert.ok(element,'Missing order: '+title);
          await act(async()=>{element.click();await settle();});
        };
        const deferred = () => {let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
        const setAccount = async user => act(async()=>{
          advanceAuthGeneration();
          useAuthStore.setState({accountOwnerId:user,status:user?'authenticated':'anonymous',isAuthenticated:Boolean(user),expiresAt:user?Date.now()+600000:null});
          await settle();
        });
        async function verify(){
          ${contents}
          await act(async()=>{root.unmount();await settle();});
          dom.window.close();
          console.log('order desk check passed');
        }
        verify().catch(error=>{console.error(error);process.exit(1);});
      `,
    },
    write: false,
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
    plugins: [
      {
        name: 'order-desk-offline-boundaries',
        setup(builder) {
          builder.onResolve(
            { filter: /^(?:react(?:\/.*)?|react-dom(?:\/.*)?|zustand(?:\/.*)?)$/ },
            (args) => ({ path: args.path, external: true }),
          );
          builder.onResolve({ filter: /^@\/stores\/authStore$/ }, () => ({
            path: 'auth',
            namespace: 'desk-fixture',
          }));
          builder.onResolve({ filter: /^@\/lib\/auth\/session-generation$/ }, () => ({
            path: 'generation',
            namespace: 'desk-fixture',
          }));
          builder.onResolve({ filter: /CustomShopLink$/ }, () => ({
            path: 'link',
            namespace: 'desk-fixture',
          }));
          builder.onResolve({ filter: /^next\/image$/ }, () => ({
            path: 'image',
            namespace: 'desk-fixture',
          }));
          builder.onLoad({ filter: /\.module\.css$/ }, () => ({
            loader: 'js',
            contents: 'export default new Proxy({}, {get:(_,key)=>String(key)});',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'desk-fixture' }, ({ path }) => ({
            loader: 'jsx',
            contents:
              path === 'auth'
                ? "import {create} from 'zustand';export const useAuthStore=create(()=>({accountOwnerId:null,status:'anonymous',isAuthenticated:false,expiresAt:null}));export default useAuthStore;"
                : path === 'generation'
                  ? 'let generation=0;export const getAuthGeneration=()=>generation;export const advanceAuthGeneration=()=>++generation;'
                  : path === 'image'
                    ? "import React from 'react';export default function Image({src,...props}){return <img src={src} {...props}/>;}"
                    : "import React from 'react';export default function ShopLink({href,prefetch,children,...props}){return <a href={href} {...props}>{children}</a>;}",
          }));
        },
      },
    ],
  });
  const run = spawnSync(process.execPath, [], {
    cwd: process.cwd(),
    input: bundled.outputFiles[0].text,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 100000,
  });
  assert.equal(run.status, 0, `${run.error?.message ?? ''}\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /order desk check passed/u);
}

test('guest lookup keeps orders private until verification and includes completed email history', async () => {
  await checkOrderDesk(`
    const active=order();
    const completed=order('completed-order','Completed fixture hoodie',{postPurchaseStage:'delivered',status:'Delivered',customerName:'Another Buyer'});
    request=async call=>{
      if(call.method==='POST'&&call.url.pathname.endsWith('/request'))return response({ok:true,retryAfter:60});
      if(call.method==='POST'&&call.url.pathname.endsWith('/verify'))return response(list([active,completed]));
      if(call.url.pathname===endpoint+'/'+active.orderToken)return response(detail(active));
      return response(none);
    };
    await mount();
    assert.doesNotMatch(document.body.textContent,/Private fixture tee|Completed fixture hoodie/);
    assert.equal(document.querySelector('#tracking-search'),null);
    await fill('tracking-email','buyer@example.test');
    await click('I don’t have the order number');
    assert.equal(document.querySelector('#tracking-reference'),null);
    assert.match(document.body.textContent,/including completed orders/);
    await submit();
    assert.deepEqual(calls.find(call=>call.method==='POST').body,{email:'buyer@example.test'});
    assert.ok(document.activeElement===document.getElementById('tracking-code'));
    assert.doesNotMatch(document.body.textContent,/Private fixture tee|Completed fixture hoodie/);
    await fill('tracking-code','123456');await submit();
    assert.match(document.body.textContent,/Private fixture tee/);
    assert.match(document.body.textContent,/Completed fixture hoodie/);
    assert.match(document.body.textContent,/On this page/);
    await fill('tracking-search','Another Buyer');
    assert.doesNotMatch(document.body.textContent,/Private fixture tee/);
    assert.match(document.body.textContent,/Completed fixture hoodie/);
    await fill('tracking-search','completed fixture');
    assert.doesNotMatch(document.body.textContent,/Private fixture tee/);
    assert.match(document.body.textContent,/Completed fixture hoodie/);
    await fill('tracking-search','no-such-item');
    assert.match(document.body.textContent,/No orders match those details/);
    await click('Clear filters');
    await open('Private fixture tee');
    assert.match(document.body.textContent,/Quantity: 1/);
    assert.match(document.body.textContent,/No tracking information yet/);
    const receipt=[...document.querySelectorAll('a')].find(link=>link.textContent.includes('View receipt'));
    assert.equal(receipt.getAttribute('href'),endpoint+'/fixture-order/receipt');
    assert.doesNotMatch(receipt.href,/payment-receipts|paypal/);
    await click('Back to orders');
    assert.match(document.body.textContent,/Completed fixture hoodie/);
    assert.equal(calls.filter(call=>call.method==='POST').length,2);
  `);
});

test('incorrect codes stay private and clearing access rejects a late detail response', async () => {
  await checkOrderDesk(`
    const active=order();const pending=deferred();let detailSignal;
    request=async call=>{
      if(call.method==='DELETE')return response({ok:true});
      if(call.url.pathname.endsWith('/request'))return response({ok:true,retryAfter:60});
      if(call.url.pathname.endsWith('/verify'))return call.body.code==='123456'
        ?response(list([active])):response({ok:false,message:'This code is incorrect or expired.'},400);
      if(call.url.pathname===endpoint+'/'+active.orderToken){detailSignal=call.signal;return pending.promise;}
      return response(none);
    };
    await mount();await fill('tracking-email','buyer@example.test');await fill('tracking-reference','ORD-fixture-order');await submit();
    await fill('tracking-code','000000');await submit();
    assert.match(document.querySelector('[role=alert]').textContent,/incorrect or expired/);
    assert.equal(document.querySelector('#tracking-search'),null);
    await fill('tracking-code','123456');await submit();
    await open('Private fixture tee');
    assert.ok(detailSignal&&!detailSignal.aborted);
    await click('Guest order');
    assert.equal(detailSignal.aborted,true);
    await act(async()=>{pending.resolve(response(detail(active)));await settle();});
    assert.doesNotMatch(document.body.textContent,/Private fixture tee|Quantity: 1/);
    assert.equal(document.querySelector('#tracking-email').value,'');
    assert.equal(document.querySelector('#tracking-reference').value,'');
    assert.equal(calls.filter(call=>call.method==='DELETE').length,1);
  `);
});

test('account switches hide old orders and ignore the earlier account response', async () => {
  await checkOrderDesk(`
    const first=order('first-owner-order','First account private item');
    const second=order('second-owner-order','Second account item');
    const pending=deferred();let detailSignal;
    request=async call=>{
      if(call.url.pathname===endpoint+'/'+first.orderToken){detailSignal=call.signal;return pending.promise;}
      return response(list(useAuthStore.getState().accountOwnerId==='owner-a'?[first]:[second],'account',
        {viewerKey:'account:'+useAuthStore.getState().accountOwnerId}));
    };
    await setAccount('owner-a');await mount();
    assert.match(document.body.textContent,/First account private item/);
    await open('First account private item');
    await setAccount('owner-b');
    assert.equal(detailSignal.aborted,true);
    assert.doesNotMatch(document.body.textContent,/First account private item/);
    assert.match(document.body.textContent,/Second account item/);
    await act(async()=>{pending.resolve(response(detail(first)));await settle();});
    assert.doesNotMatch(document.body.textContent,/First account private item/);
    assert.match(document.body.textContent,/Second account item/);
  `);
});

test('account requests keep their scope on detail and receipt URLs', async () => {
  await checkOrderDesk(`
    const active=order();
    request=async call=>call.url.pathname===endpoint+'/'+active.orderToken
      ?response(detail(active))
      :response(list([active],'account'));
    await setAccount('owner-a');await mount();await click('Your account');
    assert.equal(calls.at(-1).url.searchParams.get('access'),'account');
    await open('Private fixture tee');
    assert.equal(calls.at(-1).url.searchParams.get('access'),'account');
    const receipt=[...document.querySelectorAll('a')].find(link=>link.textContent.includes('View receipt'));
    assert.equal(new URL(receipt.href).searchParams.get('access'),'account');
    assert.match(document.body.textContent,/Payment received/);
    assert.doesNotMatch(document.body.textContent,/Shipment started|Delivered/);
  `);
});

test('an account change clears the previous checkout email, reference and code entry', async () => {
  await checkOrderDesk(`
    request=async call=>call.url.pathname.endsWith('/request')
      ?response({ok:true,retryAfter:60}):response(none);
    await mount();
    await fill('tracking-email','previous-buyer@example.test');
    await fill('tracking-reference','ORD-previous-buyer');
    await submit();await fill('tracking-code','123456');
    await setAccount('owner-b');
    assert.equal(document.querySelector('#tracking-code'),null);
    assert.equal(document.querySelector('#tracking-email').value,'');
    assert.equal(document.querySelector('#tracking-reference').value,'');
    assert.doesNotMatch(document.body.textContent,/previous-buyer@example.test|ORD-previous-buyer/);
  `);
});

test('an old timeout cannot overwrite the result of a later reset', async () => {
  await checkOrderDesk(`
    const nativeSetTimeout=globalThis.setTimeout;
    globalThis.setTimeout=(callback,delay,...args)=>nativeSetTimeout(callback,delay===30000?20:delay,...args);
    const active=order();const pending=deferred();let detailSignal;
    request=async call=>{
      if(call.method==='DELETE')return response({ok:true});
      if(call.url.pathname===endpoint+'/'+active.orderToken){detailSignal=call.signal;return pending.promise;}
      return response(list([active]));
    };
    await mount();await open('Private fixture tee');
    await act(async()=>{await new Promise(resolve=>nativeSetTimeout(resolve,35));});
    assert.equal(detailSignal.aborted,true);
    assert.equal(detailSignal.reason,'timeout');
    await click('Guest order');
    await act(async()=>{pending.reject(new Error('Synthetic late timeout'));await settle();});
    assert.doesNotMatch(document.body.textContent,/couldn’t connect|Private fixture tee/);
    assert.match(document.body.textContent,/Order access has been cleared/);
    globalThis.setTimeout=nativeSetTimeout;
  `);
});

test('expired access hides private results and prompts fresh verification', async () => {
  await checkOrderDesk(`
    const active=order();
    request=async()=>response(list([active],'email',{expiresAt:Date.now()+250}));
    await mount();assert.match(document.body.textContent,/Private fixture tee/);
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,300));});
    assert.doesNotMatch(document.body.textContent,/Private fixture tee/);
    assert.equal(document.querySelector('#tracking-search'),null);
    assert.match(document.body.textContent,/Your access has ended/);
    assert.ok(document.querySelector('#tracking-email'));
  `);
});

test('a shorter detail deadline ends access before the original list deadline', async () => {
  await checkOrderDesk(`
    const active=order();let detailDeadline;
    request=async call=>{
      if(call.url.pathname===endpoint+'/'+active.orderToken){
        detailDeadline=Date.now()+220;
        return response(detail(active,{expiresAt:detailDeadline}));
      }
      return response(list([active]));
    };
    await mount();await open('Private fixture tee');
    assert.match(document.body.textContent,/Private fixture tee/);
    assert.ok([...document.querySelectorAll('a')].some(link=>link.textContent.includes('View receipt')));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,Math.max(1,detailDeadline-Date.now()+60)));});
    assert.doesNotMatch(document.body.textContent,/Private fixture tee|ORD-fixture-order|Fixture Buyer/);
    assert.equal(document.querySelector('#tracking-search'),null);
    assert.equal([...document.querySelectorAll('a')].some(link=>link.textContent.includes('View receipt')),false);
    assert.match(document.body.textContent,/Your access has ended/);
    assert.ok(document.querySelector('#tracking-email'));
  `);
});
