'use strict';
const path = require('node:path');
const fs = require('node:fs');
const {isCodeBuddyBinary} = require('./profiles');

// Run on the official authentication service. Persist using Electron's own
// encryption service before publishing to windows; never patch app.asar or
// pretend that renderer-only state changes switch the account.
async function replaceNativeSession(session) {
  await this.initialized;
  if (this.refreshInFlight || this.loginInProgress || this.logoutInProgress) throw new Error('登录状态正在更新，请稍后重试');
  if (session !== null && (!session || !session.account || !session.account.uid || !session.auth || typeof session.auth.accessToken !== 'string' || !session.auth.accessToken)) throw new Error('账号备份无效');
  const previous = this.currentSession;
  // Reserve the official guards before the first await. A refresh or logout
  // must not overwrite this transaction while encrypted storage is pending.
  let unlock;
  this.loginInProgress = new Promise(resolve => { unlock = resolve; });
  this.refreshInFlight = true;
  this.logoutInProgress = true;
  if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = undefined; }
  const persist = async value => {
    if (value) await this.storeSession(value);
    else await this.storageService.remove(this.getStorageKey(), -1);
  };
  let succeeded = false;
  let persistedNewSession = false;
  try {
    await persist(session);
    persistedNewSession = session !== null;
    this.currentSession = session || undefined;
    this.refreshFailureRetryCount = 0;
    this._onDidChangeSession.fire(this.currentSession);
    this.scheduleRefresh();
    succeeded = true;
    return {uid:session ? String(session.account.uid) : null};
  } catch (_) {
    try {
      // A failed store may have touched an unknown encrypted record. Only
      // remove a newly written session after the write itself completed and
      // the later publish failed; never turn an uncertain write failure into
      // deletion of the native login state.
      if (previous) await persist(previous);
      else if (persistedNewSession) await persist(null);
      this.currentSession = previous;
      this._onDidChangeSession.fire(previous);
      this.scheduleRefresh();
    } catch (_) {
      throw new Error('账号切换失败，原登录态恢复未确认');
    }
    throw new Error('账号切换失败，已恢复原登录态');
  } finally {
    this.refreshInFlight = false;
    this.logoutInProgress = false;
    this.loginInProgress = undefined;
    unlock(succeeded);
  }
}

async function findNativeService(send, channel, predicate) {
  const root = await send('Runtime.evaluate', {
    expression:"process.getBuiltinModule('module').createRequire(process.execPath)('electron').ipcMain._invokeHandlers.get(" + JSON.stringify(channel) + ")",
    objectGroup:'codedaddy-auth',
  });
  if (root.exceptionDetails || root.result?.type !== 'function') throw new Error('当前 CodeBuddy 版本未找到原生认证入口');
  const seen = new Set();
  async function visit(objectId, depth) {
    // 成员上限防堆扫描（Module 级作用域上千成员），但 CodeBuddy 1.122 起
    // 认证 handler 的闭包作用域含 26+ 个成员，原 24/24 上限会把目标服务
    // 连同作用域一起跳过。放宽到 64/48，仍远小于 Module 作用域规模。
    if (!objectId || depth > 4 || seen.has(objectId) || seen.size > 48) return null;
    seen.add(objectId);
    const props = await send('Runtime.getProperties', {objectId,ownProperties:true});
    const scopes = props.internalProperties?.find(p=>p.name==='[[Scopes]]');
    if (!scopes?.value?.objectId) return null;
    const list = await send('Runtime.getProperties',{objectId:scopes.value.objectId,ownProperties:true});
    for (const scope of list.result.filter(p=>/^\d+$/.test(p.name) && /Closure/.test(p.value?.description || ''))) {
      const members = await send('Runtime.getProperties',{objectId:scope.value.objectId,ownProperties:true});
      // Do not scan the whole main-process module, global object or heap.
      if (members.result.length > 64) continue;
      for (const member of members.result.filter(p=>p.value?.type==='object' && p.value.objectId)) {
        const check = await send('Runtime.callFunctionOn',{objectId:member.value.objectId,
          functionDeclaration:predicate.toString(),returnByValue:true});
        if (check.result?.value===true) return member.value.objectId;
      }
      for (const member of members.result.filter(p=>p.value?.type==='function')) {
        const found=await visit(member.value.objectId,depth+1); if(found)return found;
      }
    }
    return null;
  }
  const objectId=await visit(root.result.objectId,0);
  if(!objectId) throw new Error('当前 CodeBuddy 版本的认证服务结构不兼容');
  return objectId;
}

function findAuthService(send) {
  return findNativeService(send, 'vscode:genie:auth:getSession', function () {
    return typeof this.getCurrentSessionAsync === 'function' && typeof this.storeSession === 'function' &&
      typeof this.scheduleRefresh === 'function' && typeof this._onDidChangeSession?.fire === 'function';
  });
}

// CodeBuddy 1.122 起会话存储重构：内存 _sessions Map 与旧 ItemTable 键值对被移除，
// 改为 catalog(SQLite conversations 表) + revision 冲突控制。读写改走 catalog.db。
// 列名与字段名的对应关系对齐官方 LC 映射：cwd 存在 workspace 列、官方时间戳为
// last_message_at（面板视图把它当 updated_at/last_activity_at 用），其余按通用
// snake_case <-> camelCase 互转。
// 以下 columnToField/fieldToColumn/nativeRow 逻辑与上方注释一致；注意这两个入口
// 函数会被整体序列化到 CodeBuddy 主进程执行，所有依赖必须内联在函数体内。
async function nativeSessionItems() {
  if (typeof this.catalog !== 'function') throw new Error('会话存储尚未就绪');
  const columnToField = column => column === 'id' ? null
    : column === 'workspace' ? 'cwd'
    : column === 'last_message_at' ? 'updatedAt'
    : column.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
  const catalog = await this.catalog();
  const rows = await catalog.db.all('SELECT * FROM conversations');
  return rows.map(row => {
    const value = {conversationId:String(row.id)};
    for (const [column, cell] of Object.entries(row)) {
      const field = columnToField(column);
      if (!field || cell == null) continue;
      value[field] = cell;
    }
    return {key:'session:' + String(row.id), value:JSON.stringify(value)};
  });
}
async function writeNativeSessions(changes) {
  return this.enqueueV2Write(async () => {
    if (typeof this.catalog !== 'function') throw new Error('会话存储尚未就绪');
    const columnToField = column => column === 'id' ? null
      : column === 'workspace' ? 'cwd'
      : column === 'last_message_at' ? 'updatedAt'
      : column.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
    const fieldToColumn = key => key === 'cwd' ? 'workspace'
      : key === 'updatedAt' ? 'last_message_at'
      : key.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
    const nativeRow = row => {
      const value = {conversationId:String(row.id)};
      for (const [column, cell] of Object.entries(row)) {
        const field = columnToField(column);
        if (!field || cell == null) continue;
        value[field] = cell;
      }
      return value;
    };
    const catalog = await this.catalog();
    const proto = Object.getPrototypeOf(catalog);
    const columns = (await catalog.db.all('PRAGMA table_info(conversations)')).map(c=>c.name);
    const columnSet = new Set(columns);
    for (const change of changes) {
      const found = await catalog.db.all('SELECT * FROM conversations WHERE id = ?', [change.id]);
      const current = found[0];
      if (!current) throw new Error('会话已变化，请刷新后重试');
      const mapped = nativeRow(current);
      if (['Working','Planning'].includes(mapped.status)) throw new Error('会话正在运行，请完成后重试');
      if (JSON.stringify(mapped) !== JSON.stringify(change.before || null)) throw new Error('会话已变化，请刷新后重试');
      // 官方公共 upsert 不保 tombstone、且不支持跨账号转移归属，因此执行受控
      // SQL diff：仅更新面板涉及的列 + revision/updated_by，随后用官方广播同步 UI。
      const updates = new Map();
      if (change.after) {
        for (const [camel, cell] of Object.entries(change.after)) {
          if (camel === 'conversationId') continue;
          const column = fieldToColumn(camel);
          if (!columnSet.has(column)) continue;
          updates.set(column, cell == null ? null : cell);
        }
      } else {
        if (columnSet.has('deleted_at')) updates.set('deleted_at', Date.now());
      }
      let revision;
      if (!updates.size) continue;
      await catalog.db.transaction(async tx => {
        revision = typeof proto.nextRevision === 'function' ? await proto.nextRevision(tx) : Date.now();
        const assignments = [...updates.keys()].map(column => column + ' = ?');
        assignments.push('revision = ?', 'updated_by = ?');
        const params = [...updates.values(), revision, 'codedaddy', change.id];
        await tx.run('UPDATE conversations SET ' + assignments.join(', ') + ' WHERE id = ?', params);
      });
      // Persisted data is authoritative. A closed window must not make callers
      // roll back files after the metadata transaction has already committed.
      const ownerUserId = updates.has('user_id') ? updates.get('user_id') : current.user_id;
      try {
        const snapshot = await catalog.getSnapshot(String(ownerUserId), undefined, true);
        const fresh = snapshot.sessions.find(s => s.conversationId === String(change.id));
        if (fresh) {
          const deleted = fresh.deletedAt != null;
          if (typeof this.broadcastV2 === 'function') this.broadcastV2(deleted ? 'delete' : 'upsert', fresh, 'codedaddy', fresh.revision ?? revision);
        }
      } catch (_) {}
    }
    return {changed:changes.length};
  });
}

async function findSessionService(send, onPause) {
  // 1.122 起 codebuddy:getSession 入口被移除，真实会话服务以绑定方法 this 的形式
  // 存在于 codebuddy:sessionBus:v2:* 安全包装器的内层回调中（不在任何闭包变量里）。
  // 用合法假事件（codebuddy: 前缀 + 无 senderFrame）触发该回调，短暂暂停抓取 this。
  const root=await send('Runtime.evaluate',{expression:"process.getBuiltinModule('module').createRequire(process.execPath)('electron').ipcMain._invokeHandlers.get('codebuddy:sessionBus:v2:list')"});
  if(root.result?.type !== 'function') throw new Error('未找到会话服务入口');
  const props=await send('Runtime.getProperties',{objectId:root.result.objectId,ownProperties:true});
  const scopes=props.internalProperties?.find(p=>p.name==='[[Scopes]]');
  if(!scopes?.value?.objectId) throw new Error('会话服务入口不兼容');
  const list=await send('Runtime.getProperties',{objectId:scopes.value.objectId,ownProperties:true});
  let callback;
  for(const scope of list.result.filter(p=>/Closure/.test(p.value?.description || ''))) {
    const members=await send('Runtime.getProperties',{objectId:scope.value.objectId,ownProperties:true});
    for(const member of members.result.filter(p=>p.value?.type==='function' && p.value.objectId)) {
      const source=await send('Runtime.callFunctionOn',{objectId:member.value.objectId,functionDeclaration:'function(){return String(this);}',returnByValue:true});
      const text=String(source.result?.value || '');
      if(text.includes('_resolveTrustedOrigin') && text.includes('resolveSubscriptionScope')) {callback=member.value.objectId;break;}
    }
    if(callback) break;
  }
  if(!callback) throw new Error('会话服务回调不兼容');
  let breakpoint, timer;
  await send('Debugger.enable');
  try {
    breakpoint=await send('Debugger.setBreakpointOnFunctionCall',{objectId:callback});
    const paused=new Promise((resolve,reject)=>{
      onPause(event=>{if(event.hitBreakpoints?.includes(breakpoint.breakpointId))resolve(event);});
      timer=setTimeout(()=>{send('Debugger.resume').catch(()=>{});reject(new Error('会话服务发现超时'));},2000);
    });
    // validateEvent 对缺省 senderFrame 直接放行；内层回调入口即被暂停。
    const invocation=send('Runtime.evaluate',{expression:"(process.getBuiltinModule('module').createRequire(process.execPath)('electron').ipcMain._invokeHandlers.get('codebuddy:sessionBus:v2:list'))('codebuddy:session-bus-readonly-probe',null)",awaitPromise:true});
    invocation.catch(()=>{}); // Timeout cleanup may run before the invocation settles.
    const event=await paused;
    const owner=await send('Debugger.evaluateOnCallFrame',{callFrameId:event.callFrames[0].callFrameId,expression:'this',objectGroup:'codedaddy-sessions'});
    await send('Debugger.resume');
    clearTimeout(timer);
    await invocation;
    const objectId=owner.result?.objectId;
    if(!objectId) throw new Error('会话服务对象不可用');
    const check=await send('Runtime.callFunctionOn',{objectId,functionDeclaration:"function(){return typeof this.enqueueV2Write==='function' && typeof this.handleV2Upsert==='function' && typeof this.catalog==='function' && typeof this._resolveTrustedOrigin==='function';}",returnByValue:true});
    if(check.result?.value!==true) throw new Error('会话服务版本不兼容');
    return objectId;
  } finally {
    clearTimeout(timer);onPause(null);
    await send('Debugger.resume').catch(()=>{});
    if(breakpoint?.breakpointId) await send('Debugger.removeBreakpoint',{breakpointId:breakpoint.breakpointId}).catch(()=>{});
    await send('Debugger.disable').catch(()=>{});
  }
}

function createCodeBuddyNative({profile,WebSocketCtor}) {
  let ws, service, sessionService, sessionConnecting, connecting, pauseListener, serial=0;
  const pending=new Map();
  function send(method,params={}) {
    return new Promise((resolve,reject)=>{
      if(!ws || ws.readyState!==1) return reject(new Error('CodeBuddy 主进程尚未连接'));
      const id=++serial;
      const timer=setTimeout(()=>{pending.delete(id);reject(new Error('CodeBuddy 主进程请求超时'));},15000);
      pending.set(id,{resolve,reject,timer});
      ws.send(JSON.stringify({id,method,params}));
    });
  }
  function close() {
    const old=ws; ws=null; service=null; sessionService=null;
    for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('CodeBuddy 主进程连接已关闭'));}
    pending.clear(); if(old) old.close();
  }
  async function connect() {
    if(ws?.readyState===1 && service) return;
    if(connecting) return connecting;
    connecting=(async()=>{
      const list=await (await fetch('http://127.0.0.1:'+profile.nativeDebugPort+'/json/list',{signal:AbortSignal.timeout(3000)})).json();
      const target=list.find(p=>p.type==='node');
      if(!target) throw new Error('未发现 CodeBuddy 主进程调试入口');
      const url=new URL(target.webSocketDebuggerUrl);
      if(url.protocol!=='ws:' || url.hostname!=='127.0.0.1' || Number(url.port)!==profile.nativeDebugPort) throw new Error('主进程调试地址无效');
      ws=new WebSocketCtor(url.href);
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error('主进程连接超时')),3000);
        ws.onopen=()=>{clearTimeout(timer);resolve();};
        ws.onerror=()=>{clearTimeout(timer);reject(new Error('主进程连接失败'));};
      });
      const socket = ws;
      ws.onclose=()=>{if(ws !== socket)return; ws=null; service=null; sessionService=null; for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('CodeBuddy 已关闭'));}pending.clear();};
      ws.onmessage=event=>{
        let msg; try{msg=JSON.parse(event.data);}catch(_){return;}
        if(msg.method==='Debugger.paused' && pauseListener) pauseListener(msg.params);
        // 主进程退出时 Node inspector 会等前端断开（WaitForFrontendEvent），导致
        // app.quit() 永久挂起、只能强制退出。before-quit 钩子会输出标记，收到后
        // 立即断开本连接，官方退出流程即可继续。
        if(msg.method==='Runtime.consoleAPICalled'){
          const args=msg.params&&msg.params.args;
          if(Array.isArray(args) && args.some(a=>a && a.value==='[codedaddy-quit-marker]')){close();return;}
        }
        const p=pending.get(msg.id);if(!p)return;
        pending.delete(msg.id);clearTimeout(p.timer);
        msg.error?p.reject(new Error('CodeBuddy 调试请求失败')):p.resolve(msg.result);
      };
      const identity=await send('Runtime.evaluate',{expression:"(()=>{const e=process.getBuiltinModule('module').createRequire(process.execPath)('electron');return {exe:process.execPath,userData:e.app.getPath('userData')};})()",returnByValue:true});
      const found=identity.result?.value;
      const normalize=p=>{
        let resolved=path.resolve(p || '');
        try { resolved=fs.realpathSync(resolved); } catch (_) {}
        return process.platform==='win32' ? resolved.toLowerCase() : resolved;
      };
      const expectedExe=process.platform==='darwin'?path.join(profile.appPath,'Contents/MacOS/Electron'):profile.appPath;
      if(!found || !(process.platform==='win32' ? isCodeBuddyBinary(found.exe,profile.id) : normalize(found.exe)===normalize(expectedExe)) || normalize(found.userData)!==normalize(profile.userDataRoot)) throw new Error('主进程不属于当前 CodeBuddy 安装或用户目录');
      // 订阅主进程控制台事件（退出标记经此推送），并安装 before-quit 钩子。
      await send('Runtime.enable');
      const hook=await send('Runtime.evaluate',{expression:"(()=>{try{const {app}=process.getBuiltinModule('module').createRequire(process.execPath)('electron');if(!app.__codedaddyQuitHook){app.__codedaddyQuitHook=true;app.on('before-quit',()=>{try{console.log('[codedaddy-quit-marker]')}catch(_){}});}return true;}catch(_){return false;}})()",returnByValue:true});
      if(hook.result?.value!==true) throw new Error('退出钩子安装失败');
      service=await findAuthService(send);
    })().catch(error=>{close();throw new Error('无法连接 CodeBuddy 认证服务：'+error.message);}).finally(()=>{connecting=null;});
    return connecting;
  }
  async function call(fn,args=[],kind='auth') {
    await connect();
    if (kind === 'sessions' && !sessionService) {
      if(!sessionConnecting) sessionConnecting=findSessionService(send, listener=>{pauseListener=listener;})
        .then(id=>{sessionService=id;}).finally(()=>{sessionConnecting=null;});
      await sessionConnecting;
    }
    const result=await send('Runtime.callFunctionOn',{objectId:kind==='sessions'?sessionService:service,functionDeclaration:fn.toString(),arguments:args.map(value=>({value})),awaitPromise:true,returnByValue:true});
    // Never include exception descriptions: official errors can embed auth data.
    if(result.exceptionDetails) throw new Error('CodeBuddy 认证操作失败，原生服务未确认成功');
    return result.result?.value;
  }
  return {
    connect,close,
    sessionItems:()=>call(nativeSessionItems,[],'sessions'),
    writeSessions:changes=>call(writeNativeSessions,[changes],'sessions'),
    read:()=>call(async function(){return (await this.getCurrentSessionAsync()) || null;}),
    replace:session=>call(replaceNativeSession,[session]),
    // Fake logout preserves the backed-up token; official logout may revoke it.
    logout:async()=>{await call(replaceNativeSession,[null]);return true;},
  };
}
module.exports={createCodeBuddyNative,findAuthService,replaceNativeSession,writeNativeSessions};
