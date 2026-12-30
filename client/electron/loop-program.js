'use strict';

// A package can select this one entry point, never a shell command or interpreter.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const pack = require('./loop-package');
const TARGET = 'run.py';
const isTask = id => typeof id === 'string' && id.startsWith('program:');

// Only the native file chooser supplies source. Never accept a path from an RPC caller.
function attachPython(name,source,home) {
  const label=String(name||'').trim();
  if (!label || label.length>50 || label!==pack.safePackageName(label)) throw new Error('请填写有效的 Loop 名称');
  const stat=fs.lstatSync(source);
  if (!stat.isFile() || path.extname(source).toLowerCase()!=='.py' || !stat.size || stat.size>32*1024*1024)
    throw new Error('请选择非空且不超过 32 MB 的 Python 文件');
  const dir=pack.installedDir(label,home);
  for (const folder of [path.dirname(path.dirname(dir)),path.dirname(dir),dir]) {
    const entry=fs.lstatSync(folder,{throwIfNoEntry:false});
    if (entry && !entry.isDirectory()) throw new Error('Loop 目录不能是符号链接或文件');
  }
  const target=path.join(dir,TARGET);
  fs.mkdirSync(dir,{recursive:true});
  if (!pack.packageDir(label,home)) {
    const markdown=pack.canonicalMarkdown({name:label,target:TARGET});
    fs.writeFileSync(path.join(dir,'LOOP.md'),markdown,{flag:'wx'});
  }
  try { fs.copyFileSync(source,target,fs.constants.COPYFILE_EXCL); }
  catch(e) {
    if (e.code==='EEXIST') throw new Error('包内已有 run.py，未覆盖原文件');
    throw e;
  }
  return {available:true};
}

function inspect(name) {
  const dir = pack.packageDir(name);
  if (!dir || !fs.lstatSync(dir).isDirectory() ||
      !fs.lstatSync(path.join(dir,TARGET),{throwIfNoEntry:false})?.isFile()) {
    throw new Error('未找到包内 run.py，请导入包含 run.py 的 Loop 包');
  }
  const hash=crypto.createHash('sha256').update(JSON.stringify([dir,TARGET]));
  let count=0, bytes=0;
  function walk(folder) {
    for (const key of fs.readdirSync(folder).sort()) {
      const file=path.join(folder,key);
      const stat=fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('程序包不支持符号链接');
      if (++count>512) throw new Error('程序包文件过多');
      if (stat.isDirectory()) { walk(file);continue; }
      // LOOP.md is rewritten by the definition editor. It is not executable code.
      if (folder===dir && key==='LOOP.md') continue;
      bytes+=stat.size;
      if (!stat.isFile() || bytes>32*1024*1024) throw new Error('程序包包含特殊文件或超过 32 MB');
      hash.update(JSON.stringify([path.relative(dir,file),stat.size])).update(fs.readFileSync(file));
    }
  }
  walk(dir);
  return {dir,key:hash.digest('hex')};
}

async function confirmLocal({dir,trial,trigger}) {
  const {dialog}=require('electron');
  if (!dialog?.showMessageBox) throw new Error('请在桌面端确认本机程序执行');
  const result=await dialog.showMessageBox({
    type:'warning',buttons:['取消',trial?'允许本次试跑':'允许投产'],defaultId:0,cancelId:0,
    message:trial?'运行本地 Python 程序？':'允许 Loop 自动运行本地程序？',
    detail:[path.join(dir,TARGET),trial?'试跑传入 --dry-run。脚本可能忽略参数并产生实际写入。':
      '投产后可按触发设置运行，无需每次确认。触发设置 '+JSON.stringify(trigger),
      '程序以当前用户权限运行，可访问本机文件与网络。请仅运行可信代码。'].join('\n\n'),
  });
  return result.response===1;
}

function output(stdout) {
  const body=stdout.trim();
  let result;
  try { result=JSON.parse(body); }
  catch { try { result=JSON.parse(body.split('\n').at(-1)); } catch {} }
  const summary=[result?.summary,result?.output,result?.text].find(v=>typeof v==='string'&&v.trim())||body;
  return {summary:summary.slice(0,12000),usage:result?.usage,tokens:Number.isSafeInteger(result?.tokens) && result.tokens>=0 ? {total_tokens:result.tokens} : result?.tokens};
}

class ProgramRunner {
  constructor({timeoutMs=3600000,confirm=confirmLocal}={}) {
    this.tasks=new Map();
    this.timeoutMs=timeoutMs;
    this.confirm=confirm;
  }
  async authorize(name,expected,trial,trigger) {
    const pkg=inspect(name);
    if (pkg.key!==expected) throw new Error('程序包已变化，请重新试跑');
    if (!await this.confirm({...pkg,trial,trigger})) throw new Error('已取消程序执行授权');
    if (inspect(name).key!==expected) throw new Error('程序包已变化，请重新试跑');
  }
  start({name,key,id,trial=false,payload}) {
    const taskId='program:'+id;
    if (this.tasks.has(taskId)) return {taskId};
    const pkg=inspect(name);
    if (!key || key!==pkg.key) throw new Error('未验收或程序包已变化，请重新试跑并投产');
    const env={};
    for (const k of ['PATH','HOME','USERPROFILE','SystemRoot','TEMP','TMP','TMPDIR','LANG','LC_ALL','TZ'])
      if (process.env[k]) env[k]=process.env[k];
    const win=process.platform==='win32';
    const python=win?'python.exe':'python3';
    if (!win) env.PATH=[env.PATH,'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'].filter(Boolean).join(':');
    const args=['-B','-E','-s','-u','-X','utf8',TARGET,...(trial?['--dry-run']:[])];
    const input=JSON.stringify({run_id:id,dry_run:trial,payload})+'\n';
    const child=spawn(python,args,{cwd:pkg.dir,env,stdio:'pipe',windowsHide:true,detached:!win,shell:false});
    let resolve,reason='',stdout='',stderr='',killTimer,spawnError;
    const done=new Promise(r=>{resolve=r;});
    const signal=sig=>{
      if (!child.pid) return;
      try {
        if (win) child.kill(sig);
        else process.kill(-child.pid,sig);
      } catch(e) { if (e.code!=='ESRCH') child.kill(sig); }
    };
    const stop=why=>{
      if (reason) return;
      reason=why;
      signal('SIGTERM');
      killTimer=setTimeout(()=>signal('SIGKILL'),1200);
    };
    const task={status:'running',stop,done};
    this.tasks.set(taskId,task);
    const timeout=setTimeout(()=>stop('timeout'),this.timeoutMs);
    child.stdout.setEncoding('utf8').on('data',s=>{stdout=(stdout+s).slice(-65536);});
    child.stderr.setEncoding('utf8').on('data',s=>{stderr=(stderr+s).slice(-3000);});
    child.stdin.on('error',()=>{}); // A program may finish without reading stdin.
    child.on('error',e=>{spawnError=e;});
    child.once('close',(code,signalName)=>{
      clearTimeout(timeout);clearTimeout(killTimer);
      if (reason && !win) signal('SIGKILL');
      const error=reason==='cancel'?'已停止程序':reason==='timeout'?'程序执行超时':
        spawnError?.code==='ENOENT'?'找不到 Python 3，请检查安装和 PATH':
        spawnError?.message || (code===0?'':('run.py 退出 '+(code??signalName)+' '+stderr.trim()));
      const status=reason==='cancel'?'cancelled':error?'failed':'completed';
      const result=output(stdout);
      if (status==='failed') result.summary=error.slice(0,3000);
      this.tasks.set(taskId,{status,result,error});
      resolve({success:true});
      setTimeout(()=>this.tasks.delete(taskId),600000).unref();
    });
    child.stdin.end(input);
    return {taskId};
  }
  async getTaskStatus(id) {
    const task=this.tasks.get(id);
    if (!task) return {status:'failed',error:'程序进程中断，无法确认结果，请核对后重试'};
    return task.status==='running'?{status:'running'}:task;
  }
  async cancel(id) {
    const task=this.tasks.get(id);
    if (!task?.stop) return {success:false,error:'程序已结束，请刷新执行结果'};
    task.stop('cancel');
    return task.done;
  }
  stop(){for(const task of this.tasks.values()) task.stop?.('cancel');}
}
module.exports={TARGET,isTask,inspect,attachPython,ProgramRunner};
