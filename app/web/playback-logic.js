'use strict';
/* Stateless, unit-testable playback selection: no DOM or network calls. */
const PlaybackLogic = (() => {
  function nextIndex(length, current, direction, shuffle, repeatMode, history=[], random=Math.random) {
    if (!Number.isInteger(length) || length<=0) return -1;
    if (length===1) return repeatMode==='off' && direction>0 ? -1 : 0;
    if (direction>0 && repeatMode==='one') return current;
    if (direction<0 && history.length) return history[history.length-1];
    if (shuffle && direction>0) {
      // Uniformly sample any *other* song, without looping or repeating the current one.
      const pick=Math.min(length-2,Math.max(0,Math.floor(random()*(length-1))));
      return pick>=current ? pick+1 : pick;
    }
    const next=current+direction;
    if(next>=length) return repeatMode==='all' ? 0 : -1;
    if(next<0) return repeatMode==='all' ? length-1 : 0;
    return next;
  }
  function shuffledTracks(tracks, random=Math.random) {
    const order=tracks.slice();
    for(let i=order.length-1;i>0;i--){
      const j=Math.floor(random()*(i+1));
      [order[i],order[j]]=[order[j],order[i]];
    }
    return order;
  }
  function validDuration(value) {return Number.isFinite(value) && value>0 ? value : 0;}
  function seekTarget(fraction, duration){
    const len=validDuration(duration);
    return len?Math.max(0,Math.min(1,Number(fraction)||0))*len:null;
  }
  function playableUrl(url){try {const u=new URL(url);return u.protocol==='https:'||u.protocol==='http:'}catch(_){return false}}
  return {nextIndex,shuffledTracks,validDuration,seekTarget,playableUrl};
})();
if(typeof module!=='undefined')module.exports=PlaybackLogic;
