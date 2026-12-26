'use strict';
/* A scroll-window renderer for large, fixed-height music lists.
   No network access; all indices are in the canonical track array. */
class VirtualTrackList {
  constructor(container, scroller, tracks, rowMarkup, bindRows) {
    this.container=container;
    this.scroller=scroller;
    this.tracks=tracks;
    this.rowMarkup=rowMarkup;
    this.bindRows=bindRows;
    this.stride=79;
    this.overscan=10;
    this.start=-1;
    this.end=-1;
    this.dragging=false;
    this.frame=0;
    this.top=document.createElement('div');
    this.bottom=document.createElement('div');
    this.top.className='virtual-spacer';
    this.bottom.className='virtual-spacer';
    container.replaceChildren(this.top,this.bottom);
    this.onScroll=()=>{
      if(this.frame||this.dragging)return;
      this.frame=requestAnimationFrame(()=>{this.frame=0;this.render()});
    };
    scroller.addEventListener('scroll',this.onScroll,{passive:true});
    this.onResize=()=>this.onScroll();
    window.addEventListener('resize',this.onResize,{passive:true});
    this.onDragStart=()=>{this.dragging=true};
    this.onDragEnd=()=>{this.dragging=false;requestAnimationFrame(()=>this.render(true))};
    container.addEventListener('dragstart',this.onDragStart);
    container.addEventListener('dragend',this.onDragEnd);
    container.addEventListener('drop',this.onDragEnd);
    this.render(true);
  }
  range(){
    const a=this.container.getBoundingClientRect();
    const b=this.scroller.getBoundingClientRect();
    const scrollTop=Math.max(0,b.top+this.scroller.clientTop-a.top);
    const start=Math.min(this.tracks.length,Math.max(0,Math.floor(scrollTop/this.stride)-this.overscan));
    const count=Math.ceil(Math.max(this.scroller.clientHeight,1)/this.stride)+this.overscan*2;
    return [start,Math.min(this.tracks.length,start+count)];
  }
  render(force=false){
    if(!this.container.isConnected){this.destroy();return}
    if(this.dragging&&!force)return;
    const [start,end]=this.range();
    if(!force&&start===this.start&&end===this.end)return;
    this.start=start;this.end=end;
    const frag=document.createDocumentFragment();
    const template=document.createElement('template');
    template.innerHTML=this.tracks.slice(start,end).map((track,index)=>this.rowMarkup(track,start+index)).join('');
    frag.append(template.content);
    for(const row of [...this.container.querySelectorAll('.track')])row.remove();
    this.container.insertBefore(frag,this.bottom);
    this.top.style.height=(start*this.stride)+'px';
    this.bottom.style.height=((this.tracks.length-end)*this.stride)+'px';
    this.bindRows(this.container,this.tracks);
  }
  refresh(){this.render(true)}
  destroy(){
    if(this.frame)cancelAnimationFrame(this.frame);
    this.scroller.removeEventListener('scroll',this.onScroll);
    window.removeEventListener('resize',this.onResize);
    this.container.removeEventListener('dragstart',this.onDragStart);
    this.container.removeEventListener('dragend',this.onDragEnd);
    this.container.removeEventListener('drop',this.onDragEnd);
  }
}
if(typeof module!=='undefined')module.exports={VirtualTrackList};
