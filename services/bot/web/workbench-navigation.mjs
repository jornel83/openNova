import {projectScenes} from '../projects/scenes.mjs';

export const menus={work:'工作台',staff:'员工',tasks:'任务'};
export const staffViews={roster:'员工名册',skills:'技能库',watch:'总管值守'};
export const taskViews={all:'全部任务',active:'进行中',attention:'待我处理',closed:'已关闭'};
const validId=value=>typeof value==='string'&&/^[\w-]{1,128}$/.test(value);

export function workbenchRoute(hash){
  const [menu,view,id,extra]=hash.replace(/^#\/?/,'').split('/');
  if(menu==='staff')return {menu,view:Object.hasOwn(staffViews,view)?view:'roster'};
  if(menu==='tasks')return {menu,view:Object.hasOwn(taskViews,view)?view:'all',id:!extra&&validId(id)?id:null};
  if(menu==='work'&&!extra){
    if(view==='new')return {menu,view,scene:Object.hasOwn(projectScenes,id)?id:null};
    if(view==='project'&&validId(id))return {menu,view,id};
  }
  return {menu:'work',view:'home'};
}
