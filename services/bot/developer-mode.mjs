/** Owned by the local workbench. Never derive this privilege from a chat, project,
 * model account, Spark role, package channel or an environment variable. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

async function confirmEnable(){
  // Use a static native prompt, with cancel as the default. The browser's request
  // times out after 30s, so never accept a late approval after that timeout.
  const script='display dialog "允许在当前数据空间开发 OpenNova 本身？应用源码修改和升级仍需单独确认。" with title "OpenNova 开发者模式" buttons {"取消", "开启"} default button 1 cancel button 1 with icon caution giving up after 20\nreturn button returned of result';
  try{
    const {stdout}=await promisify(execFile)('/usr/bin/osascript',['-e',script],{timeout:25000});
    return stdout.trim()==='开启';
  }catch{return false;}
}

export function requireDeveloperMode(mode){
  if(mode?.enabled!==true)throw Error('developer_mode_required');
}

export class DeveloperMode {
  #enabled;
  #save;
  #confirm;
  constructor(db,{confirm=confirmEnable}={}){
    // The host opens a private database per data space. Use a separate singleton,
    // outside generic operation, project, model and user-editable settings records.
    db.exec('CREATE TABLE IF NOT EXISTS opennova_developer_mode (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)))');
    this.#enabled=db.prepare('SELECT enabled FROM opennova_developer_mode WHERE id=1').get()?.enabled===1;
    this.#save=db.prepare('INSERT OR REPLACE INTO opennova_developer_mode (id,enabled) VALUES (1,?)');
    this.#confirm=confirm;
  }
  get enabled(){return this.#enabled;}
  // Harness requires the same definition object for declaration and execution.
  // Only the schema it reads on each step changes. TaskManager enforces access.
  projectTool(tool){
    if(tool.name!=='background_agent_start')return tool;
    const {selfDevelopment,candidateReview,...properties}=tool.parameters.properties;
    const standard={...tool.parameters,properties},mode=this;
    return {...tool,get parameters(){return mode.enabled?tool.parameters:standard;}};
  }
  async control(body,{interactiveWeb,requests,tasks}){
    if(interactiveWeb!==true)throw Error('developer_mode_forbidden');
    if(!body||typeof body!=='object'||Array.isArray(body))throw Error('invalid_developer_mode');
    if(!Object.keys(body).length)return {enabled:this.enabled};
    if(Object.keys(body).length!==1||!Object.hasOwn(body,'enabled')||typeof body.enabled!=='boolean')
      throw Error('invalid_developer_mode');
    const {enabled}=body;
    return requests.exclusive(async()=>{
      if(enabled===this.enabled)return {enabled};
      if(enabled&&await this.#confirm()!==true)throw Error('developer_mode_cancelled');
      if(tasks.closed||(!enabled&&tasks.developmentBusy()))throw Error('developer_mode_busy');
      this.#save.run(Number(enabled));
      this.#enabled=enabled;
      return {enabled};
    });
  }
}
