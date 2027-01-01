import React from 'react';
import {Icon} from './icons.jsx';

export function SocialBack({busy}){
  return <a className="wb-back wb-social-back" href={busy?undefined:'#/work/new/social'}
    role={busy?'link':undefined} aria-disabled={busy||undefined}>
    <Icon name="back"/>返回
  </a>;
}
