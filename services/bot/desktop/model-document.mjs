// Build model input from the same immutable bytes used for the document receipt.
import {execFile} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {MAX_NATIVE_FILE_BYTES,nativeFileMime} from './file-types.mjs';
import {officeModelText} from './office-evidence.mjs';

const exec=promisify(execFile);
const swift=fileURLToPath(new URL('../../../tools/documents/model_document.swift',import.meta.url));
const images=new Set(['image/jpeg','image/png','image/webp']);
const office=new Map(['docx','xlsx'].map(ext=>[nativeFileMime('file.'+ext),ext]));
const text=value=>({type:'text',text:value});
const empty=limitation=>({parts:[],limitation});

async function nativeEvidence(bytes,mode,signal){
  if(process.platform!=='darwin')return empty('当前系统缺少本地 PDF 和图像文字识别组件。');
  const packaged=process.env.OPENNOVA_PACKAGED==='1';
  if(packaged&&!process.env.OPENNOVA_BIN_DIR)return empty('本地 PDF 和图像文字识别组件不可用。');
  const directory=mkdtempSync(join(tmpdir(),'opennova-model-reading-'));
  try{
    writeFileSync(join(directory,'source'),bytes,{mode:0o600,flag:'wx'});
    const command=packaged?join(process.env.OPENNOVA_BIN_DIR,'opennova-model-document'):'/usr/bin/swift';
    const {stdout}=await exec(command,packaged?[mode]:[swift,mode],{cwd:directory,timeout:45000,signal,killSignal:'SIGKILL',
      env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',TMPDIR:directory},encoding:'utf8',maxBuffer:256*1024});
    signal?.throwIfAborted();
    const result=JSON.parse(stdout);
    if(result.error==='pdf_encrypted')return empty('PDF 已加密，本地读取器无法提取页面。');
    if(result.error)return empty('本地读取器未能解码此文件。');
    if(mode==='image-ocr'){
      if(typeof result.ocr!=='string'||!result.ocr.trim())return empty('当前模型只能接收文字，本地 OCR 未提取到可读文字；图片外观仍需视觉模型核对。');
      return {parts:[text('本地 OCR 文字节选\n'+result.ocr)],limitation:'当前模型收到的是本地 OCR 文字节选。颜色、构图、人物外观及识别遗漏处无法据此确认。'};
    }
    if(!Array.isArray(result.pages)||result.pages.length>16||!Number.isSafeInteger(result.pageCount)||result.pageCount<1)throw Error('invalid_local_evidence');
    const parts=[],notes=[];
    for(const page of result.pages){
      if(!Number.isSafeInteger(page.page)||page.page<1||page.page>16||typeof page.text!=='string')throw Error('invalid_local_evidence');
      if(!page.text&&!page.rendered)continue;
      const location='本次附件第 '+page.page+' 页';
      parts.push(text(location+(page.ocr?'（本地 OCR）':'')+(page.text?'\n'+page.text:'')));
      if(page.rendered){
        const path=join(directory,'page-'+page.page+'.jpg');
        if(!statSync(path).isFile()||statSync(path).size>2*1024*1024)throw Error('invalid_local_evidence');
        parts.push({type:'image',mime:'image/jpeg',bytes:readFileSync(path)});
      }
    }
    if(!parts.length)return empty('PDF 页面没有可提取的文字或图像。');
    if(result.truncated)notes.push('已提供部分内容；本次附件共 '+result.pageCount+' 页，可指定较小页码范围继续读取。');
    if(mode==='pdf-text')notes.push('提供可提取的文字层及前四页中缺少文字层页面的 OCR 节选；版面、图像和识别遗漏处无法据此确认。');
    else if(result.imagePages<result.pageCount)notes.push('页图仅覆盖已附图的页面，其他页仅提供能提取的文字。');
    return {parts,...(notes.length?{limitation:notes.join(' ')}:{})};
  }catch{
    signal?.throwIfAborted();
    return empty('本地 PDF 或图片文字提取失败，未取得可供模型读取的内容。');
  }finally{rmSync(directory,{recursive:true,force:true});}
}

export async function prepareModelDocument({bytes,mime,vision=false,signal}){
  signal?.throwIfAborted();
  if(!(bytes instanceof Uint8Array)||!bytes.byteLength||bytes.byteLength>MAX_NATIVE_FILE_BYTES)throw Error('invalid_request');
  if(images.has(mime))return vision?{parts:[{type:'image',mime,bytes:Buffer.from(bytes)}]}:nativeEvidence(bytes,'image-ocr',signal);
  if(mime==='application/pdf')return nativeEvidence(bytes,vision?'pdf-vision':'pdf-text',signal);
  if(!office.has(mime))return empty('本地读取器未识别此附件格式。');
  try{
    const result=await officeModelText(bytes,office.get(mime),signal);
    if(!result.text.trim())return empty(result.limitation||'文档中没有可提取的正文或单元格。');
    return {parts:[text(result.text)],...(result.limitation?{limitation:result.limitation}:{})};
  }catch{
    signal?.throwIfAborted();
    return empty('本地 Office 文档提取失败，文件可能已加密、结构不受支持或超出读取限额。');
  }
}
