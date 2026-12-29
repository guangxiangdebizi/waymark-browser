import { below } from './tokensCss.js';

/** Saved sign-ins in the settings (#59). */
export const signInsCss = `
.si-empty{margin:0;padding:22px;color:var(--text-2);font-size:var(--fs-s)}
#signins-card{overflow:hidden}
${below('hand', 'part')}{#signins-card .setting:has(.seg){flex-wrap:wrap}#signins-card .seg{width:100%}#signins-card .seg button{flex:1 1 auto;justify-content:center;height:auto;padding:4px 10px;text-wrap:balance}}
@media(pointer:coarse){#signins-card .seg button{min-height:44px}}
`;
