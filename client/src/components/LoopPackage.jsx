import React, {useEffect,useMemo,useState} from 'react';
import {loopApi} from '../api/loops';

function treeFor(files) {
  const root=new Map();
  for (const file of ['LOOP.md',...files]) {
    if (file==='loop.md') continue;
    let siblings=root, path='';
    for (const name of file.split('/')) {
      path=path?path+'/'+name:name;
      if (!siblings.has(name)) siblings.set(name,{name,path,children:new Map()});
      siblings=siblings.get(name).children;
    }
  }
  return root;
}

function Glyph({folder,open,name}) {
  const code=/\.(py|sh|js|ts|json|toml|yaml|yml)$/i.test(name);
  return <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" aria-hidden>
    {folder ? <path fill="currentColor" fillOpacity=".14" d={open?'M2 16V4h6l2 2h7v3M2 16l3-7h14l-3 7z':'M2 16V4h6l2 2h8v10z'}/> :
      code ? <path d="m6 6-4 4 4 4m8-8 4 4-4 4M12 3 8 17"/> :
      <path d="M4 2h8l4 4v12H4zM11 2v5h5M7 10h6m-6 3h4"/>}
  </svg>;
}

function Branch({nodes,selected,select,depth=0}) {
  const [closed,setClosed]=useState(new Set());
  const order=n=>n.path==='LOOP.md'?0:n.path==='run.py'?1:n.children.size?2:3;
  return <ul>{Array.from(nodes.values()).sort((a,b)=>order(a)-order(b)||a.name.localeCompare(b.name)).map(node=>{
    const folder=node.children.size>0,open=!closed.has(node.path);
    return <li key={node.path}>
      <button type="button" title={node.path} aria-expanded={folder?open:undefined}
        aria-current={selected===node.path?'true':undefined}
        style={{paddingLeft:8+depth*14}} onClick={()=>{
          if (!folder) return select(node.path);
          const next=new Set(closed);
          if (open) next.add(node.path); else next.delete(node.path);
          setClosed(next);
        }}>
        <span aria-hidden>{folder?(open?'⌄':'›'):''}</span>
        <Glyph name={node.name} folder={folder} open={open}/>
        <span>{node.name}</span>
      </button>
      {folder && <div hidden={!open}><Branch nodes={node.children} selected={selected} select={select} depth={depth+1}/></div>}
    </li>;
  })}</ul>;
}

export default function LoopPackage({id,name,markdown,files,t}) {
  const [draft,setDraft]=useState([]),[failed,setFailed]=useState(false);
  const [file,select]=useState('LOOP.md'),[preview,setPreview]=useState(null);
  const nodes=useMemo(()=>treeFor(files||draft),[files,draft]);
  useEffect(()=>{
    if (id || !name?.trim()) return;
    let stale=false;
    loopApi('draftPackageFiles',{name}).then(info=>{if (!stale) setDraft(info.files||[]);})
      .catch(()=>{if (!stale) setFailed(true);});
    return ()=>{stale=true;};
  },[id,name]);
  useEffect(()=>{
    if (file==='LOOP.md') return;
    let stale=false;
    setPreview(null);
    loopApi('previewPackageFile',{id,name,file}).then(result=>{if (!stale) setPreview({file,...result});})
      .catch(()=>{if (!stale) setPreview({file,reason:'failed'});});
    return ()=>{stale=true;};
  },[id,name,file,files]);
  const content=file==='LOOP.md'?markdown:preview?.file===file?preview.text:null;
  const reason=file!=='LOOP.md' && preview?.file===file && preview.reason;
  return <div className="lp-package lp-panel tb-soft-card">
    <nav aria-label={t('ia.loop.sourceView')}>
      <div className="lp-package-head" title={name}>{name||t('ia.loop.sourceView')}</div>
      <Branch nodes={nodes} selected={file} select={select}/>
      {failed && <p role="alert">{t('package.failed')}</p>}
    </nav>
    <section>
      <div className="lp-package-head"><Glyph name={file}/><span title={file}>{file}</span></div>
      <div className="lp-source" key={file}>
        {content!=null && content!=='' ? <pre className={/\.(md|txt|markdown)$/i.test(file)?'lp-prose':''}>{content}</pre> :
          <p role="status">{reason?t('package.'+reason):content===''?t('package.empty'):t('common.loading')}</p>}
      </div>
    </section>
  </div>;
}
