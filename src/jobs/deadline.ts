// Bound dependencies even if an injected adapter ignores AbortSignal. A late
// provider result is never used to initiate another billable attempt.
export async function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort:()=>void=()=>{};
  const stopped=new Promise<never>((_,reject)=>{
    abort=()=>reject(signal.reason??new Error('EXECUTION_STOPPED'));
    signal.addEventListener('abort',abort,{once:true});
  });
  try{return await Promise.race([work(),stopped]);}
  finally{signal.removeEventListener('abort',abort);}
}
