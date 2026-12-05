"""page_lab 三层泛化架构：第一层路由分类 + 第二层数据化配方库 + 参数槽位抽取 + 同课件上下文延续。

核心思路：
- 把各学科稳定、美观、数学可核查的可视化逻辑沉淀为数据化配方（RecipeSpec），直接调用
  ViewAST 高层数学/教学图元（axes / transform-grid / unit-shape / vector / function-plot /
  area-under-curve / distribution / step-flow / array-viz / graph-viz / force-diagram / circuit）；
- 命中配方时，先从课件文字/公式中确定性抽取参数初值（如 A=[[1,1],[0,1]]），模型只需用几百 token
  补齐贴合本页语境的标题、检查点与讲解（或在极速骨架阶段即可先呈现），大幅提速且稳定不崩；
- 未命中配方时无缝进入第三层（带高层图元提示词与越界/重叠校验的自由生成兜底）。
"""

from __future__ import annotations

from dataclasses import dataclass, field
import math
import re
import unicodedata
import threading
from typing import Any, Callable, Mapping


# ---------------------------------------------------------------------------
# 同课件多页上下文与用户编辑偏好缓存（相邻页共享主题、配方与命名风格）
# ---------------------------------------------------------------------------

_DECK_CONTEXT_LOCK = threading.Lock()
_DECK_CONTEXT: dict[str, dict[str, Any]] = {}


def remember_deck_recipe_context(
    material_id: str,
    page_no: int,
    recipe_id: str,
    *,
    discipline: str = "",
    title: str = "",
    param_overrides: Mapping[str, float] | None = None,
) -> None:
    if not material_id:
        return
    with _DECK_CONTEXT_LOCK:
        entry = _DECK_CONTEXT.setdefault(material_id, {"pages": {}, "preferences": {}})
        entry["pages"][int(page_no)] = {
            "recipe_id": recipe_id,
            "discipline": discipline,
            "title": title[:60],
        }
        if param_overrides:
            prefs = entry["preferences"].setdefault(recipe_id, {})
            for k, v in param_overrides.items():
                if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)):
                    prefs[str(k)] = float(v)


def get_deck_recipe_hint(material_id: str, page_no: int) -> dict[str, Any] | None:
    if not material_id:
        return None
    with _DECK_CONTEXT_LOCK:
        entry = _DECK_CONTEXT.get(material_id)
        if not entry:
            return None
        pages_map: dict[int, dict[str, Any]] = entry.get("pages") or {}
        # 优先取相邻页（page_no - 1 或 page_no + 1）
        for neighbour in (page_no - 1, page_no + 1, page_no - 2):
            if neighbour in pages_map:
                info = dict(pages_map[neighbour])
                rid = info.get("recipe_id", "")
                if rid and rid in (entry.get("preferences") or {}):
                    info["param_overrides"] = dict(entry["preferences"][rid])
                return info
    return None


def clear_deck_recipe_context() -> None:
    with _DECK_CONTEXT_LOCK:
        _DECK_CONTEXT.clear()


# ---------------------------------------------------------------------------
# 参数槽位抽取器（直接从课件公式、矩阵、数值中抽取真实初值）
# ---------------------------------------------------------------------------

_NUM = r"-?\d+(?:\.\d+)?"
_MATRIX_BRACKET_RE = re.compile(
    rf"\[\s*\[\s*({_NUM})\s*[,，\s]\s*({_NUM})\s*\]\s*[,，;；\s]\s*\[\s*({_NUM})\s*[,，\s]\s*({_NUM})\s*\]\s*\]"
)
_MATRIX_LATEX_RE = re.compile(
    rf"\\begin\{{[bpvBV]?matrix\}}\s*({_NUM})\s*&\s*({_NUM})\s*\\\\\s*({_NUM})\s*&\s*({_NUM})\s*\\end\{{[bpvBV]?matrix\}}"
)
_MATRIX_SEMICOLON_RE = re.compile(
    rf"\[\s*({_NUM})\s*[,，\s]\s*({_NUM})\s*[;；]\s*({_NUM})\s*[,，\s]\s*({_NUM})\s*\]"
)
_NORMAL_DIST_RE = re.compile(rf"[N𝒩]\s*\(\s*({_NUM})\s*[,，]\s*({_NUM})(?:\^2|²)?\s*\)")
_ARRAY_LITERAL_RE = re.compile(rf"\[\s*({_NUM}(?:\s*[,，]\s*{_NUM}){{3,9}})\s*\]")


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(val)))


def extract_page_slots(context: Mapping[str, Any]) -> dict[str, Any]:
    """从页面标题与正文直接抽取矩阵、分布参数、区间、物理/电路数值等槽位。"""
    text = f"{context.get('page_title', '')}\n{context.get('page_text', '')}"
    slots: dict[str, Any] = {"extracted_keys": []}

    # 1. 抽取 2x2 矩阵 A = [[a,b],[c,d]]
    for pattern in (_MATRIX_BRACKET_RE, _MATRIX_LATEX_RE, _MATRIX_SEMICOLON_RE):
        m = pattern.search(text)
        if m:
            a, b, c, d = (float(m.group(i)) for i in range(1, 5))
            slots["matrix"] = [
                round(_clamp(a, -3.0, 3.0), 3),
                round(_clamp(b, -3.0, 3.0), 3),
                round(_clamp(c, -3.0, 3.0), 3),
                round(_clamp(d, -3.0, 3.0), 3),
            ]
            slots["extracted_keys"].extend(["a", "b", "c", "d"])
            break

    # 2. 抽取正态分布 N(mu, sigma^2) 或显式 μ / σ
    nm = _NORMAL_DIST_RE.search(text)
    if nm:
        mu = round(_clamp(float(nm.group(1)), -3.0, 3.0), 3)
        raw_s = abs(float(nm.group(2)))
        sigma = round(_clamp(raw_s if raw_s > 0.15 else 1.0, 0.3, 2.5), 3)
        slots["mu"] = mu
        slots["sigma"] = sigma
        slots["extracted_keys"].extend(["mu", "sigma"])
    else:
        mu_m = re.search(rf"(?:μ|mu|均值)\s*[=＝]\s*({_NUM})", text, re.I)
        sg_m = re.search(rf"(?:σ|sigma|标准差)\s*[=＝]\s*({_NUM})", text, re.I)
        if mu_m:
            slots["mu"] = round(_clamp(float(mu_m.group(1)), -3.0, 3.0), 3)
            slots["extracted_keys"].append("mu")
        if sg_m and float(sg_m.group(1)) > 0:
            slots["sigma"] = round(_clamp(float(sg_m.group(1)), 0.3, 2.5), 3)
            slots["extracted_keys"].append("sigma")

    # 3. 抽取数组样本（排序/查找）
    arr_m = _ARRAY_LITERAL_RE.search(text)
    if arr_m and "matrix" not in slots:
        nums = [round(float(x), 2) for x in re.split(r"[,，]", arr_m.group(1)) if x.strip()]
        if 4 <= len(nums) <= 10:
            slots["array_items"] = nums
            slots["extracted_keys"].append("array_items")

    # 4. 抽取常见标量参数（阻尼/频率/速度/角度/电阻/电容/电压）
    scalar_specs = [
        ("zeta", rf"(?:ζ|zeta|阻尼比|阻尼系数)\s*[=＝]\s*({_NUM})", 0.02, 2.0),
        ("omega", rf"(?:ω_?0?|omega|固有频率|角频率)\s*[=＝]\s*({_NUM})", 0.5, 6.0),
        ("v0", rf"(?:v_?0|初速度)\s*[=＝]\s*({_NUM})", 5.0, 45.0),
        ("angle", rf"(?:θ|theta|发射角|倾角)\s*[=＝]\s*({_NUM})", 10.0, 80.0),
        ("R", rf"\bR\s*[=＝]\s*({_NUM})", 1.0, 20.0),
        ("C", rf"\bC\s*[=＝]\s*({_NUM})", 0.2, 5.0),
        ("V0", rf"(?:V_?0|U_?0|电源电压|电压)\s*[=＝]\s*({_NUM})", 1.0, 24.0),
        ("temp", rf"(?:τ|tau|temp|温度)\s*[=＝]\s*({_NUM})", 0.2, 4.0),
    ]
    for key, pat, lo, hi in scalar_specs:
        sm = re.search(pat, text, re.I)
        if sm:
            val = float(sm.group(1))
            if math.isfinite(val):
                slots[key] = round(_clamp(val, lo, hi), 3)
                slots["extracted_keys"].append(key)

    slots["data_origin"] = "extracted" if slots["extracted_keys"] else "sample"
    return slots


# ---------------------------------------------------------------------------
# 确定性高层图元程序构造器（每个配方调用 ViewAST 高层图元）
# ---------------------------------------------------------------------------

def _build_transform_order_program(_slots: Mapping[str, Any]) -> str:
    return """function render(input) {
      var first = Math.min(2 * input.t, 1), second = Math.max(2 * input.t - 1, 0);
      var angle = input.angle * Math.PI / 180;
      var c1 = Math.cos(angle * first), s1 = Math.sin(angle * first);
      var c2 = Math.cos(angle * second), s2 = Math.sin(angle * second);
      var x1 = 1 + (input.sx - 1) * first, y1 = 1 + (input.sy - 1) * first;
      var x2 = 1 + (input.sx - 1) * second, y2 = 1 + (input.sy - 1) * second;
      var sr = [[x2*c1, -x2*s1], [y2*s1, y2*c1]];
      var rs = [[c2*x1, -s2*y1], [s2*x1, c2*y1]];
      var nodes = [];
      function panel(id, x, label, matrix) {
        var box = {x:x,y:54,w:318,h:318};
        nodes.push(
          {id:id+'_title', type:'text', x:x, y:32, text:label},
          {id:id+'_axes', type:'axes', box:box, x_min:-4,x_max:4,y_min:-4,y_max:4,grid:true},
          {id:id+'_shape', type:'unit-shape', box:box, x_min:-4,x_max:4,y_min:-4,y_max:4,
           matrix:matrix, shape:'square', show_area:true}
        );
      }
      panel('sr', 26, '先旋转，再拉伸（SR）', sr);
      panel('rs', 376, '先拉伸，再旋转（RS）', rs);
      return {version:'ppt-ai.view.1',width:720,height:396,nodes:nodes,interactions:[],metrics:{
        area_ratio:input.sx * input.sy,
        order_gap:Math.hypot(sr[0][0]-rs[0][0],sr[0][1]-rs[0][1],sr[1][0]-rs[1][0],sr[1][1]-rs[1][1])
      }};
    }"""


def _build_linalg_matrix_program(_slots: Mapping[str, Any]) -> str:
    """线性代数 2×2 矩阵变换：双基向量拖动、变形网格、行列式变色与 det≈0 压扁、特征方向线、探针向量。"""
    return (
        "function render(input){"
        "var t=Math.max(0,Math.min(1,input.t));"
        "var ease=1-Math.pow(1-t,3);"
        "var a=1+(input.a-1)*ease,b=input.b*ease,c=input.c*ease,d=1+(input.d-1)*ease;"
        "var det=a*d-b*c,tr=a+d;"
        "var box={x:44,y:26,w:420,h:362};"
        "var xMin=-4,xMax=4,yMin=-3.5,yMax=3.5;"
        "function toX(vx){return box.x+((vx-xMin)/(xMax-xMin))*box.w;}"
        "function toY(vy){return box.y+box.h-((vy-yMin)/(yMax-yMin))*box.h;}"
        "var px=input.vx,py=input.vy;"
        "var apx=a*px+b*py,apy=c*px+d*py;"
        "var nodes=["
        "{id:'ax',type:'axes',box:box,x_min:xMin,x_max:xMax,y_min:yMin,y_max:yMax,grid:false,x_label:'x',y_label:'y'},"
        "{id:'tg',type:'transform-grid',box:box,x_min:xMin,x_max:xMax,y_min:yMin,y_max:yMax,matrix:[[a,b],[c,d]],grid_range:4,show_base:true},"
        "{id:'us',type:'unit-shape',box:box,x_min:xMin,x_max:xMax,y_min:yMin,y_max:yMax,matrix:[[a,b],[c,d]],shape:'square',show_area:true},"
        "{id:'e1',type:'vector',box:box,x_min:xMin,x_max:xMax,y_min:yMin,y_max:yMax,from:[0,0],to:[a,c],label:'Ae1',color:'#2563eb'},"
        "{id:'e2',type:'vector',box:box,x_min:xMin,x_max:xMax,y_min:yMin,y_max:yMax,from:[0,0],to:[b,d],label:'Ae2',color:'#c4622d'},"
        "{id:'v0',type:'vector',box:box,x_min:xMin,x_max:xMax,y_min:yMin,y_max:yMax,from:[0,0],to:[px,py],label:'v',color:'#64748b',dashed:true},"
        "{id:'av',type:'vector',box:box,x_min:xMin,x_max:xMax,y_min:yMin,y_max:yMax,from:[0,0],to:[apx,apy],label:'Av',color:'#0f766e'}"
        "];"
        "var disc=(a-d)*(a-d)+4*b*c;"
        "if(disc>=0&&Math.abs(b)+Math.abs(c)+Math.abs(a-d)>1e-4){"
        "var s=Math.sqrt(disc);var l1=(tr+s)/2,l2=(tr-s)/2;"
        "function eigDir(lam){var ex=Math.abs(b)>1e-4?b:(lam-d);var ey=Math.abs(b)>1e-4?(lam-a):c;var n=Math.hypot(ex,ey);return n>1e-4?[ex/n,ey/n]:null;}"
        "var d1=eigDir(l1);if(d1){nodes.push({id:'eig1',type:'line',x1:toX(-3*d1[0]),y1:toY(-3*d1[1]),x2:toX(3*d1[0]),y2:toY(3*d1[1]),style:{stroke:'#7c3aed',strokeWidth:1.4,dash:[5,4],opacity:0.75}});}"
        "var d2=eigDir(l2);if(d2&&Math.abs(l1-l2)>0.05){nodes.push({id:'eig2',type:'line',x1:toX(-3*d2[0]),y1:toY(-3*d2[1]),x2:toX(3*d2[0]),y2:toY(3*d2[1]),style:{stroke:'#7c3aed',strokeWidth:1.4,dash:[5,4],opacity:0.55}});}"
        "}"
        "var rx=486;"
        "nodes.push("
        "{id:'card',type:'rect',x:rx,y:26,w:210,h:362,rx:12,style:{fill:'#ffffff',stroke:'#e2e8f0',strokeWidth:1.2}},"
        "{id:'m_hdr',type:'text',x:rx+14,y:52,text:'实时矩阵 A(t)',style:{fill:'#0f172a',fontSize:13,fontWeight:700}},"
        "{id:'m_f',type:'formula',x:rx+14,y:96,tex:'A=\\\\begin{bmatrix}'+a.toFixed(2)+'&'+b.toFixed(2)+'\\\\\\\\'+c.toFixed(2)+'&'+d.toFixed(2)+'\\\\end{bmatrix}',style:{fill:'#0f172a',fontSize:14}},"
        "{id:'m_det',type:'text',x:rx+14,y:152,text:'det(A) = '+det.toFixed(2),style:{fill:Math.abs(det)<0.05?'#dc2626':(det>=0?'#2563eb':'#c4622d'),fontSize:14,fontWeight:700}},"
        "{id:'m_area',type:'text',x:rx+14,y:178,text:'面积缩放 = '+Math.abs(det).toFixed(2)+(det<-0.05?' (定向翻转)':''),style:{fill:'#475569',fontSize:12}},"
        "{id:'m_tr',type:'text',x:rx+14,y:202,text:'迹 tr(A) = '+tr.toFixed(2),style:{fill:'#475569',fontSize:12}},"
        "{id:'m_eig',type:'text',x:rx+14,y:226,text:disc>=0?'实特征方向：紫虚线':'无实特征方向（旋转主导）',style:{fill:'#7c3aed',fontSize:11.5,fontWeight:600}},"
        "{id:'m_probe',type:'text',x:rx+14,y:264,text:'探针 v = ('+px.toFixed(1)+', '+py.toFixed(1)+')',style:{fill:'#475569',fontSize:12}},"
        "{id:'m_av',type:'text',x:rx+14,y:288,text:'像 Av = ('+apx.toFixed(2)+', '+apy.toFixed(2)+')',style:{fill:'#0f766e',fontSize:12.5,fontWeight:700}},"
        "{id:'m_tip',type:'text',x:rx+14,y:348,text:'拖动蓝/橙手柄改基向量',style:{fill:'#64748b',fontSize:11}},"
        "{id:'m_tip2',type:'text',x:rx+14,y:368,text:'拖动绿手柄探测任意向量',style:{fill:'#64748b',fontSize:11}}"
        ");"
        "var bnds={xMin:toX(-3),xMax:toX(3),yMin:toY(3),yMax:toY(-3)};"
        "var interactions=["
        "{type:'drag-handle',id:'h_e1',label:'拖 e1',x:toX(input.a),y:toY(input.c),xParam:'a',yParam:'c',snap:0.25,color:'#2563eb',bounds:bnds,valueRange:{x:[-3,3],y:[-3,3]}},"
        "{type:'drag-handle',id:'h_e2',label:'拖 e2',x:toX(input.b),y:toY(input.d),xParam:'b',yParam:'d',snap:0.25,color:'#c4622d',bounds:bnds,valueRange:{x:[-3,3],y:[-3,3]}},"
        "{type:'drag-handle',id:'h_v',label:'拖 v',x:toX(px),y:toY(py),xParam:'vx',yParam:'vy',snap:0.25,color:'#0f766e',bounds:bnds,valueRange:{x:[-3,3],y:[-3,3]}}"
        "];"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{det:det,trace:tr},interactions:interactions,nodes:nodes};}"
    )


def _build_linalg_svd_program(_slots: Mapping[str, Any]) -> str:
    """SVD 几何分步：旋转 V^T → 沿轴缩放 Σ → 再旋转 U，单位圆变椭圆。"""
    return (
        "function render(input){"
        "var t=Math.max(0,Math.min(1,input.t));"
        "var r1=Math.min(1,t*3),r2=Math.max(0,Math.min(1,(t-1/3)*3)),r3=Math.max(0,Math.min(1,(t-2/3)*3));"
        "var th1=input.phi*Math.PI/180*r1,th2=input.psi*Math.PI/180*r3;"
        "var s1=1+(input.s1-1)*r2,s2=1+(input.s2-1)*r2;"
        "var c1=Math.cos(th1),sn1=Math.sin(th1),c2=Math.cos(th2),sn2=Math.sin(th2);"
        "var m00=c2*s1*c1-sn2*s2*sn1,m01=-c2*s1*sn1-sn2*s2*c1;"
        "var m10=sn2*s1*c1+c2*s2*sn1,m11=-sn2*s1*sn1+c2*s2*c1;"
        "var box={x:44,y:26,w:420,h:362};"
        "var stageTxt=t<0.34?'1) 旋转 V^T（对齐奇异轴）':(t<0.67?'2) 沿轴缩放 Σ（拉伸为椭圆）':'3) 旋转 U（到达最终方向）');"
        "var nodes=["
        "{id:'ax',type:'axes',box:box,x_min:-3.5,x_max:3.5,y_min:-3,y_max:3,grid:false},"
        "{id:'tg',type:'transform-grid',box:box,x_min:-3.5,x_max:3.5,y_min:-3,y_max:3,matrix:[[m00,m01],[m10,m11]],grid_range:3,show_base:true},"
        "{id:'uc',type:'unit-shape',box:box,x_min:-3.5,x_max:3.5,y_min:-3,y_max:3,matrix:[[m00,m01],[m10,m11]],shape:'circle'},"
        "{id:'u1',type:'vector',box:box,x_min:-3.5,x_max:3.5,y_min:-3,y_max:3,from:[0,0],to:[c2*s1,sn2*s1],label:'σ1 u1',color:'#2563eb'},"
        "{id:'u2',type:'vector',box:box,x_min:-3.5,x_max:3.5,y_min:-3,y_max:3,from:[0,0],to:[-sn2*s2,c2*s2],label:'σ2 u2',color:'#c4622d'},"
        "{id:'card',type:'rect',x:486,y:26,w:210,h:362,rx:12,style:{fill:'#ffffff',stroke:'#e2e8f0',strokeWidth:1.2}},"
        "{id:'h',type:'text',x:500,y:54,text:'SVD 几何分步',style:{fill:'#0f172a',fontSize:14,fontWeight:700}},"
        "{id:'f',type:'formula',x:500,y:92,tex:'A = U\\\\Sigma V^T',style:{fill:'#2563eb',fontSize:16}},"
        "{id:'st',type:'text',x:500,y:140,text:stageTxt,style:{fill:'#0f766e',fontSize:12,fontWeight:700}},"
        "{id:'sv',type:'text',x:500,y:176,text:'σ1='+input.s1.toFixed(2)+' , σ2='+input.s2.toFixed(2),style:{fill:'#334155',fontSize:12.5}},"
        "{id:'ar',type:'text',x:500,y:204,text:'面积倍率 σ1·σ2 = '+(input.s1*input.s2).toFixed(2),style:{fill:'#0f172a',fontSize:12.5,fontWeight:600}},"
        "{id:'sf',type:'step-flow',box:{x:496,y:250,w:190,h:44},steps:['V^T','Σ','U'],activeIndex:t<0.34?0:(t<0.67?1:2)}"
        "];"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{area_scale:input.s1*input.s2},interactions:[],nodes:nodes};}"
    )


def _build_matrix_addition_program(_slots: Mapping[str, Any]) -> str:
    return """function render(input) {
      var x = input.vx, y = input.vy;
      var av = [x + y, y], bv = [x, x - y];
      var bx = av[0] + input.t * bv[0], by = av[1] + input.t * bv[1];
      var box = {x:34, y:32, w:364, h:364};
      function toX(value) { return box.x + (value + 7) * box.w / 14; }
      function toY(value) { return box.y + (7 - value) * box.h / 14; }
      function arrow(id, from, to, label, color) {
        return {id:id, type:'vector', box:box, x_min:-7, x_max:7, y_min:-7, y_max:7,
          from:from, to:to, label:label, color:color};
      }
      function pair(v) { return '(' + v[0].toFixed(1) + ', ' + v[1].toFixed(1) + ')'; }
      var sum = [av[0] + bv[0], av[1] + bv[1]];
      return {version:'ppt-ai.view.1', width:720, height:420, nodes:[
        {id:'axes', type:'axes', box:box, x_min:-7, x_max:7, y_min:-7, y_max:7, grid:true},
        arrow('input', [0,0], [x,y], 'v', '#64748b'),
        arrow('av', [0,0], av, 'Av', '#2563eb'),
        arrow('bv', [0,0], bv, 'Bv', '#c4622d'),
        arrow('translated', av, [bx,by], '', '#c4622d'),
        arrow('sum', [0,0], [bx,by], '和', '#0f766e'),
        {id:'title', type:'text', x:426, y:62, text:'同一个输入，分别变换'},
        {id:'a_value', type:'text', x:426, y:117, text:'Av = ' + pair(av)},
        {id:'b_value', type:'text', x:426, y:153, text:'Bv = ' + pair(bv)},
        {id:'sum_value', type:'text', x:426, y:215, text:'(A+B)v = ' + pair(sum)},
        {id:'explain', type:'text', x:426, y:261, text:'把 Bv 平移到 Av 的末端。'}
      ], interactions:[{id:'move_input', type:'drag-handle', label:'拖 v', color:'#64748b',
        x:toX(x), y:toY(y), xParam:'vx', yParam:'vy', snap:0.25,
        bounds:{xMin:toX(-2), xMax:toX(2), yMin:toY(2), yMax:toY(-2)},
        valueRange:{x:[-2,2], y:[-2,2]}}], metrics:{sum_x:sum[0], sum_y:sum[1]}};
    }"""


def _build_determinant_program(_slots: Mapping[str, Any]) -> str:
    return """function render(input) {
      var t = input.t;
      var a = 1 + (input.a - 1) * t, b = input.b * t;
      var c = input.c * t, d = 1 + (input.d - 1) * t;
      var det = a*d - b*c, area = Math.abs(det);
      var box = {x:34, y:28, w:374, h:374};
      return {version:'ppt-ai.view.1', width:720, height:420, nodes:[
        {id:'axes', type:'axes', box:box, x_min:-6, x_max:6, y_min:-6, y_max:6, grid:true},
        {id:'original', type:'unit-shape', box:box, x_min:-6, x_max:6, y_min:-6, y_max:6,
          matrix:[[1,0],[0,1]], shape:'square'},
        {id:'image', type:'unit-shape', box:box, x_min:-6, x_max:6, y_min:-6, y_max:6,
          matrix:[[a,b],[c,d]], shape:'square', show_area:true},
        {id:'area', type:'text', x:440, y:100, text:'面积倍率 = ' + area.toFixed(2),
          style:{fill:'#0f766e', fontSize:19, fontWeight:700}},
        {id:'det', type:'text', x:440, y:145, text:'det(A) = ' + det.toFixed(2)},
        {id:'orientation', type:'text', x:440, y:196,
          text:area < 1e-6 ? '面积为零：方格被压平' : det < 0 ? '定向翻转' : '定向保持'},
        {id:'explain', type:'text', x:440, y:255, text:'原方格面积为 1。'}
      ], interactions:[], metrics:{det:det, area_scale:area}};
    }"""


def _build_prob_normal_program(_slots: Mapping[str, Any]) -> str:
    """以原坐标轴的截断值为输入，展示密度、标准分和左尾概率。"""
    return (
        "function render(input){"
        "var mu=input.mu,sg=input.sigma,zBound=input.z_bound;"
        "var t=Math.max(0,Math.min(1,input.t));"
        "var cutX=(1-t)*(mu-4*sg)+t*zBound;"
        "var curZ=(cutX-mu)/sg;"
        "var xmin=Math.min(-3.3,mu-4.5*sg),xmax=Math.max(3.3,mu+4.5*sg);"
        "var box={x:52,y:34,w:430,h:344};"
        "var pts=[];var peak=1/(sg*Math.sqrt(2*Math.PI));"
        "var yMax=Math.max(0.5,peak*1.25);"
        "for(var i=0;i<=80;i++){var x=xmin+(xmax-xmin)*i/80;var u=(x-mu)/sg;pts.push([x,peak*Math.exp(-0.5*u*u)]);}"
        "function erfApprox(z){var s=z<0?-1:1;var az=Math.abs(z)/Math.sqrt(2);var k=1/(1+0.3275911*az);var y=1-(((((1.061405429*k-1.453152027)*k)+1.421413741)*k-0.284496736)*k+0.254829592)*k*Math.exp(-az*az);return 0.5*(1+s*y);}"
        "var cdf=erfApprox(curZ);"
        "var pdfAtCut=peak*Math.exp(-0.5*curZ*curZ);"
        "function toX(vx){return box.x+((vx-xmin)/(xmax-xmin))*box.w;}"
        "function toY(vy){return box.y+box.h-(vy/yMax)*box.h;}"
        "var nodes=["
        "{id:'ax',type:'axes',box:box,x_min:xmin,x_max:xmax,y_min:0,y_max:yMax,x_label:'x',y_label:'f(x)'},"
        "{id:'dist',type:'distribution',box:box,x_min:xmin,x_max:xmax,y_min:0,y_max:yMax,points:pts,mean:mu,shade:[xmin,cutX],color:'#2563eb'},"
        "{id:'cut',type:'line',x1:toX(cutX),y1:toY(0),x2:toX(cutX),y2:toY(pdfAtCut),style:{stroke:'#0f766e',strokeWidth:2.2,dash:[4,3]}},"
        "{id:'pt',type:'point',x:toX(cutX),y:toY(pdfAtCut),r:5,style:{fill:'#0f766e'}},"
        "{id:'card',type:'rect',x:500,y:34,w:198,h:344,rx:12,style:{fill:'#ffffff',stroke:'#e2e8f0',strokeWidth:1.2}},"
        "{id:'h',type:'text',x:514,y:62,text:'正态分布读数',style:{fill:'#0f172a',fontSize:14,fontWeight:700}},"
        "{id:'f',type:'formula',x:514,y:100,tex:'X\\\\sim N('+mu.toFixed(1)+','+sg.toFixed(1)+'^2)',style:{fill:'#2563eb',fontSize:14}},"
        "{id:'v1',type:'text',x:514,y:148,text:'截断点 x = '+cutX.toFixed(2),style:{fill:'#334155',fontSize:12.5}},"
        "{id:'v2',type:'text',x:514,y:176,text:'换算后的标准分 = '+curZ.toFixed(2),style:{fill:'#334155',fontSize:12.5}},"
        "{id:'v3',type:'text',x:514,y:210,text:'累积概率 P(X≤x)',style:{fill:'#475569',fontSize:12}},"
        "{id:'v4',type:'text',x:514,y:248,text:(cdf*100).toFixed(1)+'%',style:{fill:'#0f766e',fontSize:22,fontWeight:700}},"
        "{id:'v5',type:'text',x:514,y:288,text:'峰值 f(μ) = '+peak.toFixed(3),style:{fill:'#c4622d',fontSize:12}},"
        "{id:'tip',type:'text',x:514,y:346,text:'拖动绿点改变区间上限',style:{fill:'#64748b',fontSize:11}}"
        "];"
        "var interactions=[{type:'drag-handle',id:'h_cut',label:'拖上限',x:toX(zBound),y:toY(0.05*yMax),xParam:'z_bound',snap:0.1,color:'#0f766e',bounds:{xMin:toX(-3),xMax:toX(3),yMin:box.y,yMax:box.y+box.h},valueRange:{x:[-3,3]}}];"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{probability:cdf,peak:peak},interactions:interactions,nodes:nodes};}"
    )


def _build_z_score_program(_slots: Mapping[str, Any]) -> str:
    return """
function render(input) {
  const { observation, mean, sd, t } = input;
  const current = mean + (observation - mean) * t;
  const z = (current - mean) / sd;
  const lo = Math.min(observation, mean - 3 * sd) - sd / 2;
  const hi = Math.max(observation, mean + 3 * sd) + sd / 2;
  const toX = value => 66 + (value - lo) / (hi - lo) * 588;
  const tick = index => {
    const x = toX(mean + index * sd);
    return [
      {id:'tick'+index,type:'line',x1:x,y1:153,x2:x,y2:171,style:{stroke:'#475569',strokeWidth:2}},
      {id:'number'+index,type:'text',x:x-5,y:193,text:String(index),style:{fill:'#475569',fontSize:13}}
    ];
  };
  const nodes = [
    {id:'steps',type:'step-flow',box:{x:46,y:28,w:628,h:48},steps:['从均值出发','按标准差计量','到达观测值'],activeIndex:t<0.25?0:t<1?1:2},
    {id:'axis',type:'line',x1:66,y1:162,x2:654,y2:162,style:{stroke:'#94A3B8',strokeWidth:2}},
    ...[-3,-2,-1,0,1,2,3].flatMap(tick),
    {id:'distance',type:'line',x1:toX(mean),y1:146,x2:toX(current),y2:146,style:{stroke:'#2563EB',strokeWidth:4}},
    {id:'observation',type:'point',x:toX(current),y:146,r:7,style:{fill:'#2563EB'}},
    {id:'units',type:'text',x:65,y:226,text:'刻度单位：离均值多少个标准差',style:{fill:'#475569',fontSize:13}},
    {id:'readings',type:'text',x:65,y:275,text:'当前观测值 '+current.toFixed(2)+'   均值 '+mean.toFixed(2)+'   标准差 '+sd.toFixed(2),style:{fill:'#0F172A',fontSize:16}},
    {id:'score',type:'text',x:65,y:323,text:'Z = '+z.toFixed(3),style:{fill:'#2563EB',fontSize:27,fontWeight:700}},
    {id:'formula',type:'text',x:65,y:370,text:'Z =（当前观测值 − 均值）÷ 标准差',style:{fill:'#475569',fontSize:15}}
  ];
  return {version:'ppt-ai.view.1', width:720, height:420, nodes, interactions:[], metrics:{z_score:z}};
}
"""


def _build_calculus_program(_slots: Mapping[str, Any]) -> str:
    """微积分：函数曲线、切线斜率与曲边积分阴影面积联动。"""
    return (
        "function render(input){"
        "var k=input.k,x0=input.x0,t=Math.max(0,Math.min(1,input.t));"
        "var box={x:52,y:32,w:430,h:348};"
        "var bEnd=0.2+(x0-0.2)*t;"
        "function f(x){return 0.4*k*x*x+0.6;}"
        "function df(x){return 0.8*k*x;}"
        "var pts=[],shade=[];"
        "for(var i=0;i<=64;i++){var x=-2.5+5*i/64;pts.push([x,f(x)]);}"
        "for(var j=0;j<=36;j++){var sx=bEnd*j/36;shade.push([sx,f(sx)]);}"
        "var area=0.4*k*(bEnd*bEnd*bEnd)/3+0.6*bEnd;"
        "var slope=df(bEnd),y0=f(bEnd);"
        "function toX(vx){return box.x+((vx+2.5)/5)*box.w;}"
        "function toY(vy){return box.y+box.h-((vy+0.5)/6.5)*box.h;}"
        "var tan1=[bEnd-0.9,y0-slope*0.9],tan2=[bEnd+0.9,y0+slope*0.9];"
        "var nodes=["
        "{id:'ax',type:'axes',box:box,x_min:-2.5,x_max:2.5,y_min:-0.5,y_max:6,x_label:'x',y_label:'f(x)'},"
        "{id:'ar',type:'area-under-curve',box:box,x_min:-2.5,x_max:2.5,y_min:-0.5,y_max:6,points:shade,label:'∫f(x)dx='+area.toFixed(2),color:'#0f766e'},"
        "{id:'fp',type:'function-plot',box:box,x_min:-2.5,x_max:2.5,y_min:-0.5,y_max:6,points:pts,color:'#2563eb',label:'f(x)=0.4kx²+0.6'},"
        "{id:'tan',type:'line',x1:toX(tan1[0]),y1:toY(tan1[1]),x2:toX(tan2[0]),y2:toY(tan2[1]),style:{stroke:'#c4622d',strokeWidth:2.4}},"
        "{id:'pt',type:'point',x:toX(bEnd),y:toY(y0),r:5,style:{fill:'#c4622d'}},"
        "{id:'card',type:'rect',x:500,y:32,w:198,h:348,rx:12,style:{fill:'#ffffff',stroke:'#e2e8f0',strokeWidth:1.2}},"
        "{id:'h',type:'text',x:514,y:60,text:'导数与定积分',style:{fill:'#0f172a',fontSize:14,fontWeight:700}},"
        "{id:'f',type:'formula',x:514,y:98,tex:'f(x)=0.4kx^2+0.6',style:{fill:'#2563eb',fontSize:13.5}},"
        "{id:'s1',type:'text',x:514,y:146,text:'当前位置 x = '+bEnd.toFixed(2),style:{fill:'#334155',fontSize:12.5}},"
        "{id:'s2',type:'text',x:514,y:176,text:'切线斜率 f\\'(x) = '+slope.toFixed(2),style:{fill:'#c4622d',fontSize:13,fontWeight:700}},"
        "{id:'s3',type:'text',x:514,y:212,text:'定积分面积 [0, x]',style:{fill:'#475569',fontSize:12}},"
        "{id:'s4',type:'text',x:514,y:242,text:area.toFixed(3),style:{fill:'#0f766e',fontSize:22,fontWeight:700}}"
        "];"
        "var interactions=[{type:'drag-handle',id:'h_x0',label:'拖上限 x',x:toX(x0),y:toY(f(x0)),xParam:'x0',snap:0.1,color:'#c4622d',bounds:{xMin:toX(0.2),xMax:toX(2.4),yMin:box.y,yMax:box.y+box.h},valueRange:{x:[0.2,2.4]}}];"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{slope_end:0.8*k*x0},interactions:interactions,nodes:nodes};}"
    )


def _build_ode_damped_program(_slots: Mapping[str, Any]) -> str:
    """常微分方程：二阶阻尼振子 x'' + 2ζω0 x' + ω0^2 x = 0，欠阻尼/临界阻尼/过阻尼对比。"""
    return (
        "function render(input){"
        "var z=input.zeta,w=input.omega,t=Math.max(0,Math.min(1,input.t));"
        "var box={x:52,y:32,w:430,h:348};"
        "var tMax=10,curT=Math.max(0.05,t*tMax);"
        "function sol(s){if(z<0.999){var wd=w*Math.sqrt(1-z*z);return Math.exp(-z*w*s)*(Math.cos(wd*s)+(z*w/wd)*Math.sin(wd*s));}"
        "if(Math.abs(z-1)<=0.001){return (1+w*s)*Math.exp(-w*s);}"
        "var g=w*Math.sqrt(z*z-1),r1=-z*w+g,r2=-z*w-g;return (r2*Math.exp(r1*s)-r1*Math.exp(r2*s))/(r2-r1);}"
        "var pts=[],envP=[],envN=[];"
        "for(var i=0;i<=90;i++){var s=curT*i/90;pts.push([s,sol(s)]);envP.push([s,Math.exp(-z*w*s)]);envN.push([s,-Math.exp(-z*w*s)]);}"
        "var regime=z<0.98?'欠阻尼（衰减振荡）':(z<=1.05?'临界阻尼（最快回归）':'过阻尼（缓慢无振荡）');"
        "var nodes=["
        "{id:'ax',type:'axes',box:box,x_min:0,x_max:tMax,y_min:-1.3,y_max:1.3,x_label:'时间 t',y_label:'位移 x(t)'},"
        "{id:'ep',type:'function-plot',box:box,x_min:0,x_max:tMax,y_min:-1.3,y_max:1.3,points:envP,color:'#cbd5e1',style:{strokeWidth:1.3}},"
        "{id:'en',type:'function-plot',box:box,x_min:0,x_max:tMax,y_min:-1.3,y_max:1.3,points:envN,color:'#cbd5e1',style:{strokeWidth:1.3}},"
        "{id:'fp',type:'function-plot',box:box,x_min:0,x_max:tMax,y_min:-1.3,y_max:1.3,points:pts,color:'#2563eb',label:'x(t)'},"
        "{id:'card',type:'rect',x:500,y:32,w:198,h:348,rx:12,style:{fill:'#ffffff',stroke:'#e2e8f0',strokeWidth:1.2}},"
        "{id:'h',type:'text',x:514,y:60,text:'二阶阻尼系统',style:{fill:'#0f172a',fontSize:14,fontWeight:700}},"
        "{id:'f',type:'formula',x:514,y:96,tex:'\\\\ddot{x}+2\\\\zeta\\\\omega_0\\\\dot{x}+\\\\omega_0^2 x=0',style:{fill:'#2563eb',fontSize:12.5}},"
        "{id:'r',type:'text',x:514,y:144,text:regime,style:{fill:z<0.98?'#2563eb':(z<=1.05?'#0f766e':'#c4622d'),fontSize:12.5,fontWeight:700}},"
        "{id:'v1',type:'text',x:514,y:180,text:'阻尼比 ζ = '+z.toFixed(2),style:{fill:'#334155',fontSize:12.5}},"
        "{id:'v2',type:'text',x:514,y:206,text:'固有频率 ω0 = '+w.toFixed(2),style:{fill:'#334155',fontSize:12.5}},"
        "{id:'v3',type:'text',x:514,y:240,text:'当前位移 x = '+sol(curT).toFixed(3),style:{fill:'#0f766e',fontSize:13,fontWeight:700}}"
        "];"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{decay_rate:z*w},interactions:[],nodes:nodes};}"
    )


def _build_algo_sorting_program(slots: Mapping[str, Any]) -> str:
    """算法与数据结构：冒泡/选择排序数组可视化 + 步骤流高亮。"""
    base_items = slots.get("array_items") or [38, 17, 52, 24, 61, 12, 45]
    items_js = "[" + ",".join(str(x) for x in base_items[:8]) + "]"
    return (
        "function render(input){"
        f"var src={items_js},base=[];for(var bi=0;bi<src.length;bi++){{base.push(Math.round(src[bi]*input.scale+(bi%2===0?input.offset:-input.offset)));}}"
        "var states=[{arr:base.slice(),act:[],sorted:[]}];"
        "var a=base.slice(),n=a.length;"
        "for(var i=0;i<n;i++){"
        "for(var j=0;j<n-1-i;j++){"
        "if(a[j]>a[j+1]){var tmp=a[j];a[j]=a[j+1];a[j+1]=tmp;}"
        "var s=[];for(var k=n-i;k<n;k++)s.push(k);"
        "states.push({arr:a.slice(),act:[j,j+1],sorted:s});"
        "}}"
        "var allSorted=[];for(var m=0;m<n;m++)allSorted.push(m);"
        "states.push({arr:a.slice(),act:[],sorted:allSorted});"
        "var idx=Math.min(states.length-1,Math.floor(Math.max(0,Math.min(1,input.t))*(states.length-1)));"
        "var st=states[idx];"
        "var phase=idx===0?0:(idx<states.length-1?1:2);"
        "var nodes=["
        "{id:'sf',type:'step-flow',box:{x:36,y:24,w:648,h:48},steps:['初始化数组','比较并交换相邻元素','有序区收敛完成'],activeIndex:phase},"
        "{id:'av',type:'array-viz',box:{x:44,y:96,w:632,h:258},items:st.arr,activeIndices:st.act,sortedIndices:st.sorted},"
        "{id:'st',type:'text',x:44,y:388,text:'步骤 '+idx+' / '+(states.length-1)+' · 橙色为当前比较对，青色为已就位有序区',style:{fill:'#475569',fontSize:12.5,fontWeight:600}}"
        "];"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{step_index:idx},interactions:[],nodes:nodes};}"
    )


def _build_algo_graph_program(_slots: Mapping[str, Any]) -> str:
    """图与树算法：加权无向图最小生成树 / 最短路分步选边与节点高亮。"""
    return (
        "function render(input){"
        "var t=Math.max(0,Math.min(1,input.t));"
        "var wAB=Math.round(input.w_ab),wCD=Math.round(input.w_cd);"
        "var edges=[{from:'A',to:'B',weight:wAB},{from:'A',to:'C',weight:2},{from:'B',to:'C',weight:1},{from:'B',to:'D',weight:5},{from:'C',to:'D',weight:wCD},{from:'D',to:'E',weight:2}];"
        "var sorted=edges.slice();for(var si=0;si<sorted.length;si++){for(var sj=si+1;sj<sorted.length;sj++){if(sorted[sj].weight<sorted[si].weight){var sw=sorted[si];sorted[si]=sorted[sj];sorted[sj]=sw;}}}"
        "var dsu={A:'A',B:'B',C:'C',D:'D',E:'E'};"
        "function findRoot(x){while(dsu[x]!==x)x=dsu[x];return x;}"
        "var picked=[],total=0;"
        "for(var i=0;i<sorted.length;i++){var e=sorted[i];var ra=findRoot(e.from),rb=findRoot(e.to);if(ra!==rb){dsu[ra]=rb;picked.push(e);total+=e.weight;}}"
        "var showCnt=Math.round(t*picked.length);"
        "var gEdges=[];for(var ei=0;ei<edges.length;ei++){var ce=edges[ei],idx=-1;for(var k=0;k<showCnt;k++){if(picked[k].from===ce.from&&picked[k].to===ce.to)idx=k;}"
        "gEdges.push({from:ce.from,to:ce.to,weight:ce.weight,state:idx===showCnt-1&&showCnt>0?'active':(idx>=0?'selected':'idle')});}"
        "var visited={};for(var p=0;p<showCnt;p++){visited[picked[p].from]=true;visited[picked[p].to]=true;}"
        "var rawN=[{id:'A',label:'A',x:0.15,y:0.25},{id:'B',label:'B',x:0.52,y:0.18},{id:'C',label:'C',x:0.35,y:0.76},{id:'D',label:'D',x:0.78,y:0.52},{id:'E',label:'E',x:0.88,y:0.84}];"
        "var gNodes=[];for(var ni=0;ni<rawN.length;ni++){var rn=rawN[ni];gNodes.push({id:rn.id,label:rn.label,x:rn.x,y:rn.y,state:visited[rn.id]?'visited':'idle'});}"
        "var curW=0;for(var q=0;q<showCnt;q++)curW+=picked[q].weight;"
        "var nodes=["
        "{id:'sf',type:'step-flow',box:{x:36,y:22,w:648,h:44},steps:['按边权排序','并查集判环选边','生成完整最小路径'],activeIndex:showCnt===0?0:(showCnt<picked.length?1:2)},"
        "{id:'gv',type:'graph-viz',box:{x:42,y:82,w:450,h:304},nodes:gNodes,edges:gEdges},"
        "{id:'card',type:'rect',x:510,y:82,w:176,h:304,rx:12,style:{fill:'#ffffff',stroke:'#e2e8f0',strokeWidth:1.2}},"
        "{id:'h',type:'text',x:524,y:112,text:'图路径统计',style:{fill:'#0f172a',fontSize:13.5,fontWeight:700}},"
        "{id:'s1',type:'text',x:524,y:150,text:'已选边数：'+showCnt+' / '+picked.length,style:{fill:'#0f766e',fontSize:12.5,fontWeight:700}},"
        "{id:'s2',type:'text',x:524,y:182,text:'当前权重和：'+curW,style:{fill:'#2563eb',fontSize:13,fontWeight:700}},"
        "{id:'s3',type:'text',x:524,y:214,text:'最终总权：'+total,style:{fill:'#475569',fontSize:12}},"
        "{id:'s4',type:'text',x:524,y:256,text:'调节边权可观察选边变化',style:{fill:'#64748b',fontSize:11}}"
        "];"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{total_weight:total},interactions:[],nodes:nodes};}"
    )


def _build_physics_projectile_program(_slots: Mapping[str, Any]) -> str:
    """物理：抛体轨迹与受力分析联动。"""
    return (
        "function render(input){"
        "var v0=input.v0,ang=input.angle*Math.PI/180,g=9.8,t=Math.max(0,Math.min(1,input.t));"
        "var vx=v0*Math.cos(ang),vy=v0*Math.sin(ang);"
        "var tFlight=Math.max(0.1,2*vy/g),curT=t*tFlight;"
        "var rng=vx*tFlight,hMax=vy*vy/(2*g);"
        "var xMax=Math.max(40,Math.ceil(rng*1.15/10)*10),yMax=Math.max(20,Math.ceil(hMax*1.25/5)*5);"
        "var box={x:50,y:30,w:430,h:348};"
        "var pts=[];for(var i=0;i<=60;i++){var s=curT*i/60;pts.push([vx*s,Math.max(0,vy*s-0.5*g*s*s)]);}"
        "var cx=vx*curT,cy=Math.max(0,vy*curT-0.5*g*curT*curT);"
        "function toX(x){return box.x+(x/xMax)*box.w;}function toY(y){return box.y+box.h-(y/yMax)*box.h;}"
        "var nodes=["
        "{id:'ax',type:'axes',box:box,x_min:0,x_max:xMax,y_min:0,y_max:yMax,x_label:'水平位移 x(m)',y_label:'高度 y(m)'},"
        "{id:'fp',type:'function-plot',box:box,x_min:0,x_max:xMax,y_min:0,y_max:yMax,points:pts,color:'#2563eb',label:'运动轨迹'},"
        "{id:'ball',type:'circle',cx:toX(cx),cy:toY(cy),r:7,style:{fill:'#c4622d',stroke:'#ffffff',strokeWidth:2}},"
        "{id:'mg',type:'arrow',x1:toX(cx),y1:toY(cy),x2:toX(cx),y2:Math.min(box.y+box.h-6,toY(cy)+38),label:'mg',style:{stroke:'#dc2626',strokeWidth:2}},"
        "{id:'card',type:'rect',x:500,y:30,w:198,h:348,rx:12,style:{fill:'#ffffff',stroke:'#e2e8f0',strokeWidth:1.2}},"
        "{id:'h',type:'text',x:514,y:58,text:'抛体运动与受力',style:{fill:'#0f172a',fontSize:14,fontWeight:700}},"
        "{id:'f',type:'formula',x:514,y:96,tex:'R=\\\\frac{v_0^2\\\\sin 2\\\\theta}{g}',style:{fill:'#2563eb',fontSize:14}},"
        "{id:'v1',type:'text',x:514,y:148,text:'水平射程 R = '+rng.toFixed(1)+' m',style:{fill:'#0f766e',fontSize:13,fontWeight:700}},"
        "{id:'v2',type:'text',x:514,y:178,text:'最大高度 H = '+hMax.toFixed(1)+' m',style:{fill:'#c4622d',fontSize:13,fontWeight:700}},"
        "{id:'v3',type:'text',x:514,y:208,text:'飞行时间 T = '+tFlight.toFixed(2)+' s',style:{fill:'#334155',fontSize:12.5}},"
        "{id:'fd',type:'force-diagram',cx:596,cy:306,bodyLabel:'m',forces:[{label:'v0',dx:Math.cos(ang)*52,dy:-Math.sin(ang)*52,color:'#2563eb'},{label:'mg',dx:0,dy:44,color:'#dc2626'}]}"
        "];"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{range_m:rng},interactions:[],nodes:nodes};}"
    )


def _build_circuit_rc_program(_slots: Mapping[str, Any]) -> str:
    """电路：RC 一阶充放电电路图示 + 电容电压曲线联动。"""
    return (
        "function render(input){"
        "var R=input.R,C=input.C,V0=input.V0,t=Math.max(0,Math.min(1,input.t));"
        "var tau=R*C,tMax=Math.max(10,tau*5),curT=t*tMax;"
        "var vc=V0*(1-Math.exp(-curT/tau)),ic=(V0/R)*Math.exp(-curT/tau);"
        "var pts=[];for(var i=0;i<=64;i++){var s=curT*i/64;pts.push([s,V0*(1-Math.exp(-s/tau))]);}"
        "var box={x:340,y:34,w:352,h:340};"
        "var nodes=["
        "{id:'cir',type:'circuit',box:{x:20,y:34,w:296,h:210},elements:[{kind:'resistor',label:'R',value:R.toFixed(1)+' Ω'},{kind:'capacitor',label:'C',value:C.toFixed(1)+' F'}],currentLabel:'当前电流 I(t) = '+ic.toFixed(2)+' A'},"
        "{id:'info',type:'rect',x:26,y:256,w:284,h:118,rx:10,style:{fill:'#ffffff',stroke:'#e2e8f0',strokeWidth:1.2}},"
        "{id:'f',type:'formula',x:40,y:288,tex:'V_C(t)=V_0(1-e^{-t/\\\\tau}),\\\\;\\\\tau=RC',style:{fill:'#2563eb',fontSize:13}},"
        "{id:'m1',type:'text',x:40,y:326,text:'时间常数 τ = '+tau.toFixed(2)+' s',style:{fill:'#0f766e',fontSize:13,fontWeight:700}},"
        "{id:'m2',type:'text',x:40,y:352,text:'电容电压 Vc = '+vc.toFixed(2)+' V / '+V0.toFixed(1)+' V',style:{fill:'#334155',fontSize:12.5}},"
        "{id:'ax',type:'axes',box:box,x_min:0,x_max:tMax,y_min:0,y_max:Math.max(5,V0*1.15),x_label:'t (s)',y_label:'Vc (V)'},"
        "{id:'fp',type:'function-plot',box:box,x_min:0,x_max:tMax,y_min:0,y_max:Math.max(5,V0*1.15),points:pts,color:'#2563eb',label:'充电曲线 Vc(t)'}"
        "];"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{tau:tau},interactions:[],nodes:nodes};}"
    )


def _build_dl_softmax_program(_slots: Mapping[str, Any]) -> str:
    """深度学习：Softmax / 注意力温度调节与概率分布演化（复用模板包理念）。"""
    return (
        "function render(input){"
        "var tau=Math.max(0.15,input.temp),boost=input.boost,t=Math.max(0,Math.min(1,input.t));"
        "var raw=[0.8,1.5+boost*t,0.4,-0.3,1.1];"
        "var mx=Math.max.apply(null,raw);"
        "var exps=[],sum=0;for(var i=0;i<raw.length;i++){var ev=Math.exp((raw[i]-mx)/tau);exps.push(ev);sum+=ev;}"
        "var probs=[],entropy=0,pSum=0;for(var j=0;j<exps.length;j++){var pj=Number((exps[j]/sum).toFixed(3));probs.push(pj);pSum+=pj;if(pj>1e-9)entropy-=pj*Math.log(pj);}"
        "var nodes=["
        "{id:'sf',type:'step-flow',box:{x:36,y:20,w:648,h:44},steps:['计算打分 Logits','除以温度 τ 缩放','Softmax 归一化权重'],activeIndex:t<0.33?0:(t<0.67?1:2)},"
        "{id:'ch',type:'chart',x:38,y:82,w:440,h:304,chart:{chartType:'bar',title:'注意力 / Softmax 概率分布',xLabel:'Token',yLabel:'权重',categories:['k1','k2(焦点)','k3','k4','k5'],series:[{name:'权重 p_i',values:probs,color:'#2563eb'}],yDomain:[0,1]}},"
        "{id:'card',type:'rect',x:496,y:82,w:194,h:304,rx:12,style:{fill:'#ffffff',stroke:'#e2e8f0',strokeWidth:1.2}},"
        "{id:'h',type:'text',x:510,y:112,text:'温度与分布锐度',style:{fill:'#0f172a',fontSize:13.5,fontWeight:700}},"
        "{id:'f',type:'formula',x:510,y:152,tex:'p_i=\\\\frac{e^{z_i/\\\\tau}}{\\\\sum_j e^{z_j/\\\\tau}}',style:{fill:'#2563eb',fontSize:13.5}},"
        "{id:'v1',type:'text',x:510,y:202,text:'温度 τ = '+tau.toFixed(2),style:{fill:'#334155',fontSize:12.5}},"
        "{id:'v2',type:'text',x:510,y:230,text:'最大权重 = '+Math.max.apply(null,probs).toFixed(3),style:{fill:'#0f766e',fontSize:13,fontWeight:700}},"
        "{id:'v3',type:'text',x:510,y:258,text:'信息熵 H = '+entropy.toFixed(3),style:{fill:'#c4622d',fontSize:12.5,fontWeight:600}},"
        "{id:'v4',type:'text',x:510,y:304,text:tau<0.7?'低温：分布尖锐集中':(tau>1.6?'高温：分布趋于均匀':'中温：平衡聚焦与探索'),style:{fill:'#475569',fontSize:11.5}}"
        "];"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{prob_sum:pSum},interactions:[],nodes:nodes};}"
    )


# ---------------------------------------------------------------------------
# 数据化配方库声明（新增学科只需追加一条 RecipeSpec）
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class RecipeSpec:
    id: str
    discipline: str
    default_title: str
    default_summary: str
    keywords: tuple[str, ...]
    formula_hints: tuple[str, ...]
    params_factory: Callable[[Mapping[str, Any]], list[dict[str, Any]]]
    presets: tuple[dict[str, Any], ...]
    timeline: dict[str, Any]
    explain: tuple[str, ...]
    math_checks: tuple[dict[str, Any], ...]
    program_builder: Callable[[Mapping[str, Any]], str]
    priority: int = 10


def _transform_order_params(_slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "angle", "label": "旋转角", "min": -90, "max": 90, "step": 5, "default": 45, "unit": "°"},
        {"id": "sx", "label": "横向倍率", "min": 0.5, "max": 2.5, "step": 0.1, "default": 2, "unit": ""},
        {"id": "sy", "label": "纵向倍率", "min": 0.5, "max": 2.5, "step": 0.1, "default": 0.8, "unit": ""},
    ]


def _linalg_params(slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    mat = slots.get("matrix") or [1.0, 0.8, 0.0, 1.0]
    return [
        {"id": "a", "label": "a (e1 横分量)", "min": -3.0, "max": 3.0, "step": 0.1, "default": float(mat[0]), "unit": ""},
        {"id": "b", "label": "b (e2 横分量)", "min": -3.0, "max": 3.0, "step": 0.1, "default": float(mat[1]), "unit": ""},
        {"id": "c", "label": "c (e1 纵分量)", "min": -3.0, "max": 3.0, "step": 0.1, "default": float(mat[2]), "unit": ""},
        {"id": "d", "label": "d (e2 纵分量)", "min": -3.0, "max": 3.0, "step": 0.1, "default": float(mat[3]), "unit": ""},
        {"id": "vx", "label": "探针 vx", "min": -3.0, "max": 3.0, "step": 0.1, "default": -1.2, "unit": ""},
        {"id": "vy", "label": "探针 vy", "min": -3.0, "max": 3.0, "step": 0.1, "default": 1.4, "unit": ""},
    ]


def _svd_params(_slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "s1", "label": "奇异值 σ1", "min": 0.2, "max": 2.8, "step": 0.1, "default": 2.0, "unit": ""},
        {"id": "s2", "label": "奇异值 σ2", "min": 0.2, "max": 2.8, "step": 0.1, "default": 0.7, "unit": ""},
        {"id": "phi", "label": "预旋转角 φ", "min": -90.0, "max": 90.0, "step": 5.0, "default": 35.0, "unit": "°"},
        {"id": "psi", "label": "后旋转角 ψ", "min": -90.0, "max": 90.0, "step": 5.0, "default": 25.0, "unit": "°"},
    ]


def _normal_params(slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "mu", "label": "均值 μ", "min": -3.0, "max": 3.0, "step": 0.1, "default": float(slots.get("mu", 0.0)), "unit": ""},
        {"id": "sigma", "label": "标准差 σ", "min": 0.3, "max": 2.5, "step": 0.1, "default": float(slots.get("sigma", 1.0)), "unit": ""},
        {"id": "z_bound", "label": "截断上限 z（原坐标）", "min": -3.0, "max": 3.0, "step": 0.1, "default": 1.0, "unit": ""},
    ]


def _z_score_params(_slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "observation", "label": "观测值", "min": 0, "max": 100, "step": 1, "default": 70},
        {"id": "mean", "label": "均值 μ", "min": 0, "max": 100, "step": 1, "default": 50},
        {"id": "sd", "label": "标准差 σ", "min": 1, "max": 30, "step": 1, "default": 10},
    ]


def _calculus_params(_slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "k", "label": "曲率系数 k", "min": 0.2, "max": 2.0, "step": 0.1, "default": 1.0, "unit": ""},
        {"id": "x0", "label": "积分上限 x", "min": 0.2, "max": 2.4, "step": 0.1, "default": 1.6, "unit": ""},
    ]


def _ode_params(slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "zeta", "label": "阻尼比 ζ", "min": 0.05, "max": 2.0, "step": 0.05, "default": float(slots.get("zeta", 0.25)), "unit": ""},
        {"id": "omega", "label": "固有频率 ω0", "min": 0.5, "max": 5.0, "step": 0.1, "default": float(slots.get("omega", 2.0)), "unit": "rad/s"},
    ]


def _sort_params(_slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "scale", "label": "数值尺度", "min": 0.5, "max": 2.0, "step": 0.1, "default": 1.0, "unit": ""},
        {"id": "offset", "label": "扰动偏移", "min": -10.0, "max": 10.0, "step": 1.0, "default": 0.0, "unit": ""},
    ]


def _graph_params(_slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "w_ab", "label": "边 A-B 权重", "min": 1.0, "max": 12.0, "step": 1.0, "default": 4.0, "unit": ""},
        {"id": "w_cd", "label": "边 C-D 权重", "min": 1.0, "max": 12.0, "step": 1.0, "default": 6.0, "unit": ""},
    ]


def _physics_params(slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "v0", "label": "初速度 v0", "min": 5.0, "max": 45.0, "step": 1.0, "default": float(slots.get("v0", 22.0)), "unit": "m/s"},
        {"id": "angle", "label": "发射角 θ", "min": 10.0, "max": 80.0, "step": 1.0, "default": float(slots.get("angle", 45.0)), "unit": "°"},
    ]


def _circuit_params(slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "R", "label": "电阻 R", "min": 1.0, "max": 20.0, "step": 0.5, "default": float(slots.get("R", 4.0)), "unit": "Ω"},
        {"id": "C", "label": "电容 C", "min": 0.2, "max": 5.0, "step": 0.1, "default": float(slots.get("C", 1.0)), "unit": "F"},
        {"id": "V0", "label": "电源电压 V0", "min": 2.0, "max": 24.0, "step": 1.0, "default": float(slots.get("V0", 12.0)), "unit": "V"},
    ]


def _dl_params(slots: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [
        {"id": "temp", "label": "温度 τ", "min": 0.2, "max": 3.5, "step": 0.1, "default": float(slots.get("temp", 1.0)), "unit": ""},
        {"id": "boost", "label": "焦点增益", "min": -1.5, "max": 3.0, "step": 0.1, "default": 1.0, "unit": ""},
    ]


def _lagrange_params(_slots):
    return [
        {"id": "x", "label": "查询点 x", "min": -0.8, "max": 1, "step": 0.05, "default": 0.7},
        {"id": "y_mid", "label": "中间节点 y₁", "min": 0, "max": 3, "step": 0.1, "default": 0.5},
    ]


def _build_lagrange_program(_slots):
    return """function render(input) {
  var u = -1 + (input.x + 1) * input.t;
  function interpolated(x) {
    return x*(x-1)/2 + input.y_mid*(1-x*x) + x*(x+1);
  }
  var points = [];
  for (var i=0; i<=60; i++) {
    var x = -1 + i/30;
    points.push([x, interpolated(x)]);
  }
  var result = interpolated(u);
  var frame = {x:64,y:50,w:592,h:312};
  var axes = {box:frame,x_min:-1.1,x_max:1.1,y_min:-0.2,y_max:3.4};
  return {version:'ppt-ai.view.1',width:720,height:420,metrics:{interpolated:result},interactions:[],nodes:[
    Object.assign({},axes,{id:'axes',type:'axes',x_label:'x',y_label:'L₂(x)'}),
    Object.assign({},axes,{id:'curve',type:'function-plot',points:points,color:'#2563eb'}),
    Object.assign({},axes,{id:'samples',type:'scatter',points:[[-1,1],[0,input.y_mid],[1,2]],color:'#334155'}),
    Object.assign({},axes,{id:'probe',type:'scatter',points:[[u,result]],color:'#b45309'}),
    {id:'value',type:'text',x:70,y:32,text:'x = '+u.toFixed(2)+'    L₂(x) = '+result.toFixed(3)}
  ]};
}"""


def _interpolation_uniqueness_params(_slots):
    return [{"id": "n", "label": "多项式的次数上界 n", "min": 1, "max": 6, "step": 1, "default": 3}]


def _build_interpolation_uniqueness(_slots):
    return """function render(input) {
  var n = input.n, nodes = [
    {id:'axis',type:'line',x1:88,y1:120,x2:632,y2:120,style:{stroke:'#94a3b8'}},
    {id:'bound',type:'rect',x:120,y:210,w:n*66,h:36,style:{fill:'#475569'}},
    {id:'required',type:'rect',x:120,y:310,w:(n+1)*66*input.t,h:36,style:{fill:'#0f766e'}},
    {id:'bound_label',type:'text',x:120,y:196,text:'非零多项式最多 '+n+' 个不同零点'},
    {id:'required_label',type:'text',x:120,y:296,text:'在插值节点处相合，差多项式需要 '+(n+1)+' 个零点'}
  ];
  for (var i=0; i<=n; i++) {
    nodes.push({id:'zero'+i,type:'circle',cx:90+i*540/n,cy:120,r:7,
      style:{fill:i/n<=input.t?'#0f766e':'#cbd5e1'}});
  }
  return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],nodes:nodes,
    metrics:{required_zeros:n+1,degree_bound:n}};
}"""


def _causal_fourier_params(_slots):
    return [
        {"id": "a", "label": "衰减系数 a", "min": 0.5, "max": 4, "step": 0.1, "default": 2},
        {"id": "omega", "label": "扫描频率上限 ω", "min": 1, "max": 6, "step": 0.1, "default": 4},
    ]


def _build_causal_fourier(_slots):
    return """function render(input) {
  var a=input.a, w=input.omega*input.t, mag=1/Math.sqrt(a*a+w*w);
  var timeBox={x:46,y:62,w:286,h:284}, spectrumBox={x:376,y:62,w:296,h:284};
  var time={box:timeBox,x_min:0,x_max:6,y_min:0,y_max:1.1};
  var frequency={box:spectrumBox,x_min:-6,x_max:6,y_min:0,y_max:2.1};
  var signal=[], spectrum=[];
  for(var i=0;i<=60;i++){
    var x=i/10, omega=-6+i/5;
    signal.push([x,Math.exp(-a*x)]);
    spectrum.push([omega,1/Math.sqrt(a*a+omega*omega)]);
  }
  return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],
    metrics:{magnitude:mag,phase:-Math.atan(w/a)},nodes:[
      Object.assign({},time,{id:'time_axis',type:'axes',x_label:'t',y_label:'f(t)'}),
      Object.assign({},time,{id:'decay',type:'function-plot',points:signal,color:'#0f766e'}),
      Object.assign({},frequency,{id:'frequency_axis',type:'axes',x_label:'ω',y_label:'|F(ω)|'}),
      Object.assign({},frequency,{id:'magnitude',type:'function-plot',points:spectrum,color:'#2563eb'}),
      Object.assign({},frequency,{id:'scan',type:'scatter',points:[[w,mag]],color:'#b45309'}),
      {id:'readout',type:'text',x:375,y:380,text:'ω = '+w.toFixed(2)+'，|F(ω)| = '+mag.toFixed(3)}
    ]};
}"""


def _newton_params(_slots):
    return [
        {"id": "mass", "label": "物体质量 m", "min": 0.5, "max": 5, "step": 0.5, "default": 2, "unit": "kg"},
        {"id": "force", "label": "水平拉力 F", "min": 1, "max": 20, "step": 1, "default": 6, "unit": "N"},
    ]


def _build_newton_second_law(_slots):
    return """function render(input) {
  var m=input.mass, F=input.force, t=input.t;
  var a=F/m, v=a*t, s=0.5*a*t*t;
  var plot={box:{x:76,y:60,w:560,h:230},x_min:0,x_max:1,y_min:0,y_max:45};
  var pts=[];
  for (var i=0;i<=20;i++){var tt=i/20; pts.push([tt,a*tt]);}
  var frac=Math.min(1, s/20);
  var bx=100+frac*470;
  var forceLen=20+120*(F/20);
  var vLen=10+110*(v/45);
  return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],metrics:{accel:a,velocity:v},nodes:[
    Object.assign({},plot,{id:'v_axes',type:'axes',x_label:'归一化时间',y_label:'速度 v (m/s)'}),
    Object.assign({},plot,{id:'v_line',type:'function-plot',points:pts,color:'#2563eb'}),
    Object.assign({},plot,{id:'v_probe',type:'scatter',points:[[t,v]],color:'#b45309'}),
    {id:'track',type:'line',x1:96,y1:340,x2:640,y2:340,style:{stroke:'#94a3b8',strokeWidth:4}},
    {id:'block',type:'rect',x:bx,y:300,w:44,h:40,style:{fill:'#475569'}},
    {id:'force',type:'arrow',x1:bx+44,y1:318,x2:bx+44+forceLen,y2:318,label:'F',style:{stroke:'#dc2626',strokeWidth:3}},
    {id:'velocity',type:'arrow',x1:bx+22,y1:270,x2:bx+22+vLen,y2:270,label:'v',style:{stroke:'#2563eb',strokeWidth:3}},
    {id:'readout',type:'text',x:96,y:392,text:'a = F/m = '+a.toFixed(2)+' m/s²，v = '+v.toFixed(2)+' m/s'}
  ]};
}"""


def _mod8_counter_params(_slots):
    return [
        {"id": "dir", "label": "方向 X（0 加法 / 1 减法）", "min": 0, "max": 1, "step": 1, "default": 0},
        {"id": "q0", "label": "初始状态 Q", "min": 0, "max": 7, "step": 1, "default": 0},
    ]


def _build_mod8_counter(_slots):
    return """function render(input) {
  var dir=input.dir, t=input.t;
  var steps=Math.min(8, Math.round(t*8));
  var raw=input.q0+steps*(1-2*dir), state=((raw%8)+8)%8;
  var nodes=[];
  for (var i=0;i<3;i++){
    var bit=(state>>(2-i))&1;
    nodes.push({id:'ff'+i,type:'rect',x:150+i*160,y:96,w:120,h:86,style:{fill:bit?'#0f766e':'#e2e8f0',stroke:'#475569'}});
    nodes.push({id:'ff_label'+i,type:'text',x:210+i*160,y:84,text:'Q'+(2-i),style:{textAnchor:'middle'}});
  }
  for (var j=0;j<8;j++){
    nodes.push({id:'pulse'+j,type:'circle',cx:120+j*68,cy:290,r:13,style:{fill:j<steps?'#2563eb':'#e2e8f0',stroke:'#64748b'}});
  }
  nodes.push({id:'pulse_bar',type:'rect',x:104,y:250,w:Math.max(8,steps*68),h:12,style:{fill:'#93c5fd'}});
  nodes.push({id:'z_lamp',type:'circle',cx:600,cy:150,r:26,style:{fill:((state===0&&dir===0)||(state===7&&dir===1))?'#dc2626':'#e2e8f0',stroke:'#475569'}});
  nodes.push({id:'readout',type:'text',x:104,y:352,text:'状态 = '+state+'，方向 = '+(dir===0?'加法':'减法')+'，脉冲 = '+steps});
  return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],metrics:{state:state,pulses:steps},nodes:nodes};
}"""


def _sequence_lock_params(_slots):
    return [{"id": "err", "label": "错误输入插入步（0 表示无错误）", "min": 0, "max": 3, "step": 1, "default": 0}]


def _build_sequence_lock(_slots):
    return """function render(input) {
  var err=input.err, t=input.t;
  var steps=Math.min(3, Math.floor(t*3.999));
  var idx = steps<=1 ? 0 : (steps===2 ? 1 : 2);
  if (err>0 && steps>=err) idx=3;
  var unlock = (idx===2 && err===0) ? 1 : 0;
  var names=['R','B','C','E'];
  var colors=['#e2e8f0','#e2e8f0','#e2e8f0','#e2e8f0'];
  colors[idx]=idx===3?'#dc2626':'#0f766e';
  var nodes=[];
  for (var i=0;i<4;i++){
    nodes.push({id:'state'+i,type:'circle',cx:130+i*150,cy:150,r:40,style:{fill:colors[i],stroke:'#475569'}});
    nodes.push({id:'state_label'+i,type:'text',x:130+i*150,y:158,text:names[i],style:{fill:'#0f172a',fontSize:20,fontWeight:700,textAnchor:'middle'}});
  }
  for (var j=0;j<3;j++){
    nodes.push({id:'edge'+j,type:'arrow',x1:174+j*150,y1:150,x2:236+j*150,y2:150,style:{stroke:'#64748b',strokeWidth:2}});
  }
  nodes.push({id:'input_marks',type:'rect',x:96+Math.min(steps,3)*150,y:210,w:68,h:10,style:{fill:'#2563eb'}});
  nodes.push({id:'err_lamp',type:'circle',cx:560,cy:250,r:20,style:{fill:err>0?'#dc2626':'#e2e8f0',stroke:'#475569'}});
  nodes.push({id:'z_lamp',type:'circle',cx:600,cy:320,r:24,style:{fill:unlock?'#0f766e':'#cbd5e1',stroke:'#475569'}});
  nodes.push({id:'readout',type:'text',x:96,y:300,text:'当前状态 '+names[idx]+'，Z = '+unlock});
  return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],metrics:{state_index:idx,unlock:unlock},nodes:nodes};
}"""


def _cluster_params(_slots):
    return [
        {"id": "clusters", "label": "聚类个数 k", "min": 2, "max": 3, "step": 1, "default": 2},
        {"id": "spread", "label": "样本离散度", "min": 0.2, "max": 1, "step": 0.1, "default": 0.5},
    ]


def _build_cluster_segmentation(_slots):
    return """function render(input) {
  var k=input.clusters, spread=input.spread, t=input.t;
  var base=[[-2.4,-0.4],[-1.7,0.6],[-2.9,0.8],[-2.0,-1.2],[2.1,0.9],[2.7,0.2],[1.6,1.8],[2.3,-0.4],[0.2,-2.3],[-0.5,-1.9],[1.0,-1.6],[0.1,-2.7]];
  var centers2=[[-2.2,0.0],[0.7,-0.9]], centers3=[[-2.2,0.0],[2.2,0.6],[-0.1,-2.1]];
  var groups2=[0,0,0,0,1,1,1,1,1,1,1,1], groups3=[0,0,0,0,1,1,1,1,2,2,2,2];
  var centers = k===3 ? centers3 : centers2;
  var groups = k===3 ? groups3 : groups2;
  var palette=['#2563eb','#0f766e','#b45309'];
  function px(v){return 90+(v+3.6)/7.2*540;}
  function py(v){return 330-(v+3.4)/6.8*250;}
  var nodes=[];
  for (var i=0;i<base.length;i++){
    var jx=Math.sin(i*2.3)*0.35*spread, jy=Math.cos(i*1.7)*0.35*spread;
    var bx=px(base[i][0]+jx), by=py(base[i][1]+jy);
    nodes.push({id:'pt'+i,type:'circle',cx:bx,cy:by,r:6,style:{fill:palette[groups[i]]}});
    var c=centers[groups[i]];
    nodes.push({id:'link'+i,type:'line',x1:bx,y1:by,x2:px(c[0]*t),y2:py(c[1]*t),style:{stroke:'#94a3b8',strokeWidth:1,opacity:0.6}});
  }
  for (var g=0; g<k; g++){
    var c2=centers[g];
    nodes.push({id:'centroid'+g,type:'rect',x:px(c2[0]*t)-8,y:py(c2[1]*t)-8,w:16,h:16,style:{fill:'#0f172a'}});
  }
  nodes.push({id:'readout',type:'text',x:96,y:388,text:'k = '+k+'，离散度 = '+spread.toFixed(1)});
  return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],metrics:{clusters:k},nodes:nodes};
}"""


def _porter_params(_slots):
    return [
        {"id": "rivalry", "label": "现有竞争强度", "min": 1, "max": 5, "step": 1, "default": 3},
        {"id": "buyers", "label": "买方议价能力", "min": 1, "max": 5, "step": 1, "default": 3},
        {"id": "suppliers", "label": "供方议价能力", "min": 1, "max": 5, "step": 1, "default": 3},
    ]


def _build_porter_five_forces(_slots):
    return """function render(input) {
  var r=input.rivalry, b=input.buyers, s=input.suppliers, t=input.t;
  var c={x:360,y:236};
  var axes=[[360,66],[604,243],[511,392],[209,392],[116,243]];
  var values=[r,b,3,3,s];
  var scale=0.25+0.75*t;
  var poly=[];
  for (var i=0;i<5;i++){
    poly.push([c.x+(axes[i][0]-c.x)*values[i]/5*scale, c.y+(axes[i][1]-c.y)*values[i]/5*scale]);
  }
  var seg=t*4, si=Math.min(3,Math.floor(seg)), frac=seg-si;
  var p0=axes[si], p1=axes[si+1];
  var scanX=p0[0]+(p1[0]-p0[0])*frac, scanY=p0[1]+(p1[1]-p0[1])*frac;
  var nodes=[];
  for (var j=0;j<5;j++){
    nodes.push({id:'spoke'+j,type:'line',x1:c.x,y1:c.y,x2:axes[j][0],y2:axes[j][1],style:{stroke:'#cbd5e1',strokeWidth:1}});
  }
  nodes.push({id:'threat',type:'polygon',points:poly,style:{fill:'#dbeafe',stroke:'#2563eb',strokeWidth:2}});
  nodes.push({id:'scan',type:'circle',cx:scanX,cy:scanY,r:7,style:{fill:'#b45309'}});
  nodes.push({id:'readout',type:'text',x:96,y:36,text:'平均威胁等级 = '+((r+b+s+3+3)/5).toFixed(2)+' / 5'});
  return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],metrics:{avg_threat:(r+b+s+3+3)/5},nodes:nodes};
}"""


def _airline_squeeze_params(_slots):
    return [
        {"id": "fuel", "label": "布伦特油价", "min": 40, "max": 120, "step": 5, "default": 70, "unit": "$/桶"},
        {"id": "fare", "label": "平均票价", "min": 280, "max": 460, "step": 10, "default": 380, "unit": "$"},
        {"id": "labor", "label": "机组人工成本", "min": 170, "max": 250, "step": 5, "default": 210, "unit": "$"},
    ]


def _build_airline_squeeze(_slots):
    return """function render(input) {
  var fuel=input.fuel, fare=input.fare, labor=input.labor, t=input.t;
  var fuelCost=fuel*2.1, margin=fare-fuelCost-labor, sx=0.88;
  var baseX=118;
  var bars=[
    {id:'bar_fare',label:'平均票价',val:'$'+fare.toFixed(0),y:82,w:fare*sx,fill:'#2563eb',valColor:'#1d4ed8'},
    {id:'bar_fuel',label:'燃油成本',val:'$'+fuelCost.toFixed(1),y:156,w:fuelCost*sx,fill:'#c4622d',valColor:'#9a3412'},
    {id:'bar_labor',label:'人工成本',val:'$'+labor.toFixed(0),y:230,w:labor*sx,fill:'#475569',valColor:'#334155'},
    {id:'bar_margin',label:'净利润',val:(margin>=0?'+$':'-$')+Math.abs(margin).toFixed(1),y:304,w:Math.max(8,Math.abs(margin)*sx),fill:margin>=0?'#0f766e':'#dc2626',valColor:margin>=0?'#0f766e':'#dc2626'}
  ];
  var nodes=[
    {id:'title_bar',type:'text',x:baseX,y:44,text:'单客收入与成本结构拆解（美元）',style:{fill:'#0f172a',fontSize:14,fontWeight:700}},
    {id:'baseline',type:'line',x1:baseX,y1:68,x2:baseX,y2:352,style:{stroke:'#94a3b8',strokeWidth:1.5}}
  ];
  for (var i=0;i<bars.length;i++){
    var b=bars[i];
    var bw=Math.min(405,Math.max(8,b.w));
    nodes.push({id:b.id+'_lbl',type:'text',x:baseX-10,y:b.y+22,text:b.label,style:{fill:'#1e293b',fontSize:13,fontWeight:600,textAnchor:'end'}});
    nodes.push({id:b.id,type:'rect',x:baseX+2,y:b.y,w:bw,h:34,style:{fill:b.fill}});
    nodes.push({id:b.id+'_val',type:'text',x:baseX+bw+10,y:b.y+22,text:b.val,style:{fill:b.valColor,fontSize:13,fontWeight:700}});
  }
  var col=Math.min(7,Math.floor(t*7.99));
  var yr=2017+col;
  var bandX=590+col*12;
  nodes.push({id:'year_band',type:'rect',x:bandX,y:76,w:12,h:276,style:{fill:'#dbeafe',opacity:0.75}});
  nodes.push({id:'year_marker',type:'line',x1:bandX+6,y1:68,x2:bandX+6,y2:354,style:{stroke:'#0f172a',strokeWidth:2,dash:[6,4]}});
  nodes.push({id:'year_lbl',type:'text',x:Math.min(672,bandX+6),y:58,text:yr+'年',style:{fill:'#1e293b',fontSize:12,fontWeight:700,textAnchor:'middle'}});
  nodes.push({id:'readout',type:'text',x:baseX,y:390,text:'票价 $'+fare.toFixed(0)+' − 燃油 $'+fuelCost.toFixed(1)+' − 人工 $'+labor.toFixed(0)+' = 利润 '+(margin>=0?'+$':'-$')+Math.abs(margin).toFixed(1),style:{fill:'#0f172a',fontSize:14,fontWeight:600}});
  return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],metrics:{margin:margin},nodes:nodes};
}"""


def _fourier_impulse_params(_slots):
    return [{"id": "amp", "label": "冲激强度 A", "min": 0.5, "max": 2, "step": 0.1, "default": 1}]


def _build_fourier_impulse(_slots):
    return """function render(input) {
  var amp=input.amp, t=input.t, omega=-3+6*t;
  function yPix(v){return 62+(2.5-v)/3*284;}
  var timeBox={x:46,y:62,w:286,h:284}, freqBox={x:376,y:62,w:296,h:284};
  var time={box:timeBox,x_min:-3,x_max:3,y_min:-0.5,y_max:2.5};
  var freq={box:freqBox,x_min:-3,x_max:3,y_min:-0.5,y_max:2.5};
  return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],
    metrics:{F_omega:amp,probe_omega:omega},nodes:[
      Object.assign({},time,{id:'time_axis',type:'axes',x_label:'t',y_label:'δ(t)'}),
      {id:'impulse',type:'arrow',x1:189,y1:346,x2:189,y2:yPix(amp),label:'A='+amp.toFixed(1),style:{stroke:'#dc2626',strokeWidth:3}},
      Object.assign({},freq,{id:'freq_axis',type:'axes',x_label:'ω',y_label:'F(ω)'}),
      {id:'flat',type:'line',x1:376,y1:yPix(amp),x2:672,y2:yPix(amp),style:{stroke:'#2563eb',strokeWidth:3}},
      Object.assign({},freq,{id:'probe',type:'scatter',points:[[omega,amp]],color:'#b45309'}),
      {id:'readout',type:'text',x:376,y:384,text:'ω = '+omega.toFixed(2)+'，F(ω) = '+amp.toFixed(1)}
    ]};
}"""


RECIPE_CATALOG: tuple[RecipeSpec, ...] = (
    RecipeSpec(
        id="newton_second_law",
        discipline="physics",
        default_title="牛顿第二定律：F = ma",
        default_summary="改变质量与拉力，观察加速度、速度曲线与物体位移如何联动。",
        keywords=("f = ma", "newton"),
        formula_hints=("f = ma",),
        params_factory=_newton_params,
        presets=(),
        timeline={"duration_s": 6, "stops": [{"t": 0, "label": "静止：刚施加拉力"}, {"t": 0.5, "label": "速度随时间线性增长"}, {"t": 1, "label": "位移按平方增长"}]},
        explain=("加速度由合外力与质量共同决定：a = F/m。", "速度曲线斜率即加速度，位移随时间的平方增长。"),
        math_checks=(
            {"key": "accel", "formula": "force/mass", "source": "F = ma"},
            {"key": "velocity", "formula": "force/mass*t", "source": "v = at"},
        ),
        program_builder=_build_newton_second_law,
        priority=17,
    ),
    RecipeSpec(
        id="mod8_reversible_counter",
        discipline="digital_logic",
        default_title="同步模 8 可逆计数器",
        default_summary="切换加减方向与初始状态，观察三个触发器状态随脉冲翻转。",
        keywords=("模8", "可逆计数器"),
        formula_hints=(),
        params_factory=_mod8_counter_params,
        presets=(),
        timeline={"duration_s": 8, "stops": [{"t": 0, "label": "初始状态"}, {"t": 0.5, "label": "翻转四个脉冲"}, {"t": 1, "label": "完成八个脉冲"}]},
        explain=("加法时状态逐脉冲加一，减法时逐脉冲减一。", "状态在 000 与 111 之间循环，进位或借位点亮 Z。"),
        math_checks=(),
        program_builder=_build_mod8_counter,
        priority=18,
    ),
    RecipeSpec(
        id="sequence_lock_fsm",
        discipline="digital_logic",
        default_title="时序锁状态转移",
        default_summary="按 00→01→11 输入推进状态，插入错误输入会进入 E 并复位。",
        keywords=("时序锁", "jk触发器", "状态图"),
        formula_hints=(),
        params_factory=_sequence_lock_params,
        presets=(),
        timeline={"duration_s": 6, "stops": [{"t": 0, "label": "输入 00，回到状态 R"}, {"t": 0.5, "label": "输入 01，进入状态 B"}, {"t": 1, "label": "输入 11，到达 C 并开锁"}]},
        explain=("正确序列为 00、01、11，到达 C 时 Z=1 开锁。", "任何偏离正确序列的输入都会进入错误状态 E。"),
        math_checks=(),
        program_builder=_build_sequence_lock,
        priority=18,
    ),
    RecipeSpec(
        id="cluster_segmentation",
        discipline="machine_learning",
        default_title="聚类与市场细分",
        default_summary="切换聚类个数与样本离散度，观察质心收敛与样本归组。",
        keywords=("market segmentation", "computing clusters"),
        formula_hints=(),
        params_factory=_cluster_params,
        presets=(),
        timeline={"duration_s": 6, "stops": [{"t": 0, "label": "质心从原点出发"}, {"t": 0.5, "label": "样本按最近质心归组"}, {"t": 1, "label": "质心收敛到各簇中心"}]},
        explain=("样本按到质心的距离归入最近的簇。", "k 越大簇越细，离散度越大边界越模糊。"),
        math_checks=(),
        program_builder=_build_cluster_segmentation,
        priority=14,
    ),
    RecipeSpec(
        id="porter_five_forces",
        discipline="business",
        default_title="波特五力威胁评估",
        default_summary="调节三种议价力量，观察五力雷达图与平均威胁等级变化。",
        keywords=("porter", "five forces"),
        formula_hints=(),
        params_factory=_porter_params,
        presets=(),
        timeline={"duration_s": 5, "stops": [{"t": 0, "label": "五力轮廓展开"}, {"t": 0.5, "label": "扫描到下半区"}, {"t": 1, "label": "完整威胁雷达"}]},
        explain=("五力越强，行业整体盈利空间越受限。", "平均威胁等级汇总五项力量的强弱。"),
        math_checks=(
            {"key": "avg_threat", "formula": "(rivalry+buyers+suppliers+3+3)/5", "source": "五力威胁等级 1~5 的平均"},
        ),
        program_builder=_build_porter_five_forces,
        priority=16,
    ),
    RecipeSpec(
        id="airline_cost_squeeze",
        discipline="business",
        default_title="票价与燃油成本挤压",
        default_summary="调节油价、票价与人工成本，观察利润被两端成本挤压的变化。",
        keywords=("labor costs", "fares", "fuel"),
        formula_hints=(),
        params_factory=_airline_squeeze_params,
        presets=(),
        timeline={"duration_s": 8, "stops": [{"t": 0, "label": "2017：低油价红利"}, {"t": 0.5, "label": "人工上涨侵蚀利润"}, {"t": 1, "label": "2024：利润空间收窄"}]},
        explain=("燃油与人工是主要成本项，票价决定收入上限。", "收入改善慢于成本上涨时，利润被持续压缩。"),
        math_checks=(
            {"key": "margin", "formula": "fare - fuel*2.1 - labor", "source": "利润 = 票价 − 燃油成本 − 人工成本"},
        ),
        program_builder=_build_airline_squeeze,
        priority=16,
    ),
    RecipeSpec(
        id="fourier_impulse_pair",
        discipline="signal_processing",
        default_title="单位冲激的傅里叶变换",
        default_summary="拖动强度并沿频率轴扫描，观察 δ(t) 对应平坦的常数谱。",
        keywords=("unit-impulse", "fourier"),
        formula_hints=(),
        params_factory=_fourier_impulse_params,
        presets=(),
        timeline={"duration_s": 6, "stops": [{"t": 0, "label": "冲激位于原点"}, {"t": 0.5, "label": "扫描到零频"}, {"t": 1, "label": "全频段幅值相同"}]},
        explain=("冲激的频谱在所有频率上幅值相同。", "任何频率处的 F(ω) 都等于冲激强度 A。"),
        math_checks=(
            {"key": "F_omega", "formula": "amp", "source": "δ(t) 的傅里叶变换为常数 1"},
            {"key": "probe_omega", "formula": "-3+6*t", "source": "频率轴扫描位置"},
        ),
        program_builder=_build_fourier_impulse,
        priority=19,
    ),
    RecipeSpec(
        id="interpolation_uniqueness",
        discipline="numerical_analysis",
        default_title="插值多项式的唯一性",
        default_summary="对比差多项式的次数上界与插值节点强制产生的零点数。",
        keywords=("若不唯一", "个不同的零点"),
        formula_hints=("qn", "ln(xi)"),
        params_factory=_interpolation_uniqueness_params,
        presets=(),
        timeline={"duration_s": 5, "stops": [{"t": 0, "label": "确定次数上界"}, {"t": 1, "label": "数完插值节点"}]},
        explain=("两个插值多项式在所有节点相等，所以差多项式在这些节点为零。", "所需零点数超过次数上界，因此差多项式恒为零。"),
        math_checks=(
            {"key": "required_zeros", "formula": "n+1", "source": "差多项式在 n+1 个互异插值节点处为零"},
            {"key": "degree_bound", "formula": "n", "source": "两插值多项式的次数均不超过 n"},
        ),
        program_builder=_build_interpolation_uniqueness,
        priority=15,
    ),
    RecipeSpec(
        id="causal_exponential_fourier",
        discipline="signal_processing",
        default_title="因果指数信号的傅里叶变换",
        default_summary="改变时间域衰减速度，沿频率轴扫描复频谱的幅值与相位。",
        keywords=("causal", "因果指数信号"),
        formula_hints=("u(t)", "𝑢(𝑡)", "a+jω"),
        params_factory=_causal_fourier_params,
        presets=(),
        timeline={"duration_s": 6, "stops": [{"t": 0, "label": "从零频率开始"}, {"t": 1, "label": "扫描至指定频率"}]},
        explain=("a 必须大于零，时域信号才随时间衰减。", "幅值关于频率为偶函数，相位为奇函数。"),
        math_checks=(
            {"key": "magnitude", "formula": "1/sqrt(a^2+(omega*t)^2)", "source": "|F(ω)|=1/√(a²+ω²)"},
            {"key": "phase", "formula": "-atan(omega*t/a)", "source": "∠F(ω)=-arctan(ω/a)"},
        ),
        program_builder=_build_causal_fourier,
        priority=14,
    ),
    RecipeSpec(
        id="lagrange_interpolation",
        discipline="numerical_analysis",
        default_title="拉格朗日插值",
        default_summary="用互异横坐标上的三个教学样例点构造二次插值多项式，跟踪查询点与曲线读数。",
        keywords=("拉格朗日多项式", "拉格朗日插值", "lagrange polynomial", "lagrange basis"),
        formula_hints=("li(xj)", "kronecker delta", "拉氏基函数"),
        params_factory=_lagrange_params,
        presets=(),
        timeline={"duration_s": 5, "stops": [{"t": 0, "label": "从左端节点出发"}, {"t": 1, "label": "读取插值结果"}]},
        explain=("横坐标 −1、0、1 固定且互异，基函数分母恒非零。", "调整中间节点的纵坐标，观察多项式始终穿过三个节点。"),
        math_checks=({
            "key": "interpolated",
            "formula": "((x+1)*t-1)*((x+1)*t-2)/2+y_mid*(1-((x+1)*t-1)^2)+((x+1)*t-1)*(x+1)*t",
            "source": "L(x) = Σ yᵢ lᵢ(x), lᵢ(xⱼ)=δᵢⱼ",
            "tolerance": 1e-6,
        },),
        program_builder=_build_lagrange_program,
        priority=14,
    ),
    RecipeSpec(
        id="linalg_transform_order",
        discipline="linear_algebra",
        default_title="变换次序：先旋转还是先拉伸",
        default_summary="拖动旋转角和横纵倍率，对照同一方格以相反次序变换后的形状与面积。",
        keywords=("矩阵乘矩阵", "矩阵乘法", "matrix multiplication", "先转再拉", "先拉再转", "先旋转再拉伸", "先拉伸再旋转", "变换不交换", "矩阵乘法不满足交换律"),
        formula_hints=("交换律失效", "sr ≠ rs"),
        params_factory=_transform_order_params,
        presets=(
            {"id": "compare", "label": "非等比拉伸", "params": {"angle": 45, "sx": 2, "sy": 0.8}},
            {"id": "uniform", "label": "等比拉伸", "params": {"angle": 45, "sx": 1.5, "sy": 1.5}},
        ),
        timeline={"duration_s": 5, "stops": [
            {"t": 0, "label": "原始方格"}, {"t": 0.5, "label": "各自完成第一步"},
            {"t": 1, "label": "对照两种次序的结果"},
        ]},
        explain=("两种次序的面积倍率均为横向倍率乘纵向倍率。", "横纵倍率相等时，等比拉伸与旋转可交换。"),
        math_checks=({"key": "area_ratio", "formula": "sx * sy", "source": "最终面积倍率", "tolerance": 1e-4},),
        program_builder=_build_transform_order_program,
        priority=29,
    ),
    RecipeSpec(
        id="linalg_svd_steps",
        discipline="linear_algebra",
        default_title="奇异值分解 SVD 几何三步",
        default_summary="拖动奇异值与旋转角，观察任意矩阵如何拆解为旋转—缩放—再旋转。",
        keywords=("svd", "奇异值分解", "奇异值", "singular value", "uσv", "u\\sigma v"),
        formula_hints=("u\\sigma", "v^t", "σ1", "σ2"),
        params_factory=_svd_params,
        presets=(
            {"id": "ellipse", "label": "标准拉伸", "params": {"s1": 2.0, "s2": 0.7, "phi": 35, "psi": 25}},
            {"id": "isotropic", "label": "等比放大", "params": {"s1": 1.6, "s2": 1.6, "phi": 20, "psi": 20}},
            {"id": "rank1", "label": "近似降秩", "params": {"s1": 2.4, "s2": 0.2, "phi": 45, "psi": -30}},
        ),
        timeline={
            "duration_s": 6,
            "stops": [
                {"t": 0.0, "label": "原始单位圆与正交基"},
                {"t": 0.34, "label": "第一步：V^T 旋转对齐奇异轴"},
                {"t": 0.67, "label": "第二步：Σ 沿坐标轴拉伸缩放"},
                {"t": 1.0, "label": "第三步：U 旋转到最终椭圆"},
            ],
        },
        explain=("单位圆经 SVD 必定映射为椭圆，半轴长即奇异值 σ1、σ2", "面积缩放倍率等于奇异值乘积 σ1·σ2"),
        math_checks=({"key": "area_scale", "formula": "s1 * s2", "source": "SVD 面积倍率 = σ1·σ2", "tolerance": 1e-4},),
        program_builder=_build_linalg_svd_program,
        priority=25,
    ),
    RecipeSpec(
        id="linalg_matrix_addition",
        discipline="linear_algebra",
        default_title="矩阵加法：分别变换再相加",
        default_summary="移动同一个向量，观察 Av、Bv 和它们首尾相接后的结果。",
        keywords=("矩阵加法", "矩阵相加", "matrix addition"),
        formula_hints=(),
        params_factory=lambda _: [
            {"id": "vx", "label": "输入横坐标", "min": -2, "max": 2, "step": 0.25, "default": 1},
            {"id": "vy", "label": "输入纵坐标", "min": -2, "max": 2, "step": 0.25, "default": 1.5},
        ],
        presets=(),
        timeline={"duration_s": 4, "stops": [
            {"t": 0, "label": "同一输入分别得到 Av 和 Bv"},
            {"t": 1, "label": "首尾相接得到 (A+B)v"},
        ]},
        explain=("把 Bv 平移到 Av 的末端，向量和等于矩阵 A+B 作用在 v 上的结果。",),
        math_checks=(
            {"key": "sum_x", "formula": "2*vx+vy", "source": "(A+B)v 的横坐标", "tolerance": 1e-6},
            {"key": "sum_y", "formula": "vx", "source": "(A+B)v 的纵坐标", "tolerance": 1e-6},
        ),
        program_builder=_build_matrix_addition_program,
    ),
    RecipeSpec(
        id="linalg_determinant",
        discipline="linear_algebra",
        default_title="行列式：面积与方向",
        default_summary="改变矩阵的两列，观察单位方格的面积、定向及面积为零时的形状。",
        keywords=("行列式", "determinant"),
        formula_hints=("ad-bc", "ad−bc"),
        params_factory=lambda slots: _linalg_params(slots)[:4],
        presets=(
            {"id": "stretch", "label": "面积放大 6 倍", "params": {"a": 2, "b": 0, "c": 0, "d": 3}},
            {"id": "shear", "label": "剪切：面积不变", "params": {"a": 1, "b": 1, "c": 0, "d": 1}},
            {"id": "collapse", "label": "压到横轴：面积为零", "params": {"a": 1, "b": 0, "c": 0, "d": 0}},
            {"id": "reflect", "label": "反射：定向翻转", "params": {"a": 1, "b": 0, "c": 0, "d": -1}},
        ),
        timeline={"duration_s": 4, "stops": [
            {"t": 0, "label": "原方格面积为 1"},
            {"t": 1, "label": "读出面积倍率和定向"},
        ]},
        explain=("面积倍率等于 |det(A)|，行列式的符号表示定向是否翻转。",),
        math_checks=({"key": "det", "formula": "(1+(a-1)*t)*(1+(d-1)*t)-b*c*t*t",
                      "source": "det(A) = ad − bc", "tolerance": 1e-6},),
        program_builder=_build_determinant_program,
    ),
    RecipeSpec(
        id="linalg_matrix_transform",
        discipline="linear_algebra",
        default_title="线性变换：基向量、网格与行列式",
        default_summary="拖动蓝/橙基向量或切换预设，实时观察空间形变、面积缩放、特征方向与探针向量。",
        keywords=(
            "矩阵", "线性变换", "基向量", "行列式", "特征值", "特征向量", "空间视角", "平行四边形",
            "剪切", "旋转矩阵", "矩阵乘向量", "matrix-vector", "linear transformation",
        ),
        formula_hints=("det", "ad-bc", "av", "ax=λx", "bmatrix", "pmatrix"),
        params_factory=_linalg_params,
        presets=(
            {"id": "identity", "label": "恒等", "params": {"a": 1, "b": 0, "c": 0, "d": 1}},
            {"id": "rotate45", "label": "旋转 45°", "params": {"a": 0.7, "b": -0.7, "c": 0.7, "d": 0.7}},
            {"id": "shear", "label": "水平剪切", "params": {"a": 1, "b": 1.2, "c": 0, "d": 1}},
            {"id": "reflect", "label": "x 轴反射", "params": {"a": 1, "b": 0, "c": 0, "d": -1}},
            {"id": "project", "label": "投影 (det=0)", "params": {"a": 1, "b": 1, "c": 0.5, "d": 0.5}},
        ),
        timeline={
            "duration_s": 5,
            "stops": [
                {"t": 0.0, "label": "恒等变换：单位正方形"},
                {"t": 0.5, "label": "线性形变过程：基向量移动"},
                {"t": 1.0, "label": "目标矩阵：平行四边形与行列式"},
            ],
        },
        explain=(
            "矩阵的每一列就是变换后的基向量 Ae1、Ae2，决定了整个空间的形变",
            "行列式 det(A)=ad-bc 等于单位正方形的有向面积，det=0 时空间被压扁且不可逆",
        ),
        math_checks=(
            {"key": "det", "formula": "(1 + (a - 1) * (1 - (1 - t)^3)) * (1 + (d - 1) * (1 - (1 - t)^3)) - (b * (1 - (1 - t)^3)) * (c * (1 - (1 - t)^3))", "source": "det(A)=ad-bc", "tolerance": 1e-4},
        ),
        program_builder=_build_linalg_matrix_program,
        priority=20,
    ),
    RecipeSpec(
        id="statistics_z_score",
        discipline="probability",
        default_title="Z 分数与标准化",
        default_summary="用标准差为单位，测量观测值离均值的距离与方向。",
        keywords=("z score", "z-score", "标准分", "标准化分数"),
        formula_hints=(),
        params_factory=_z_score_params,
        presets=(
            {"id": "below", "label": "低于均值", "params": {"observation": 40, "mean": 50, "sd": 10}},
            {"id": "above", "label": "高于均值两个标准差", "params": {"observation": 70, "mean": 50, "sd": 10}},
        ),
        timeline={"duration_s": 4, "stops": [
            {"t": 0, "label": "均值处的标准分为 0"},
            {"t": 0.5, "label": "以标准差为单位测量距离"},
            {"t": 1, "label": "读出观测值的 Z 分数"},
        ]},
        explain=("Z 分数可用于任意分布，表示观测值偏离均值几个标准差",),
        math_checks=({
            "key": "z_score", "formula": "t*(observation-mean)/sd",
            "source": "原页 Z = (observation − mean) / SD；动画按 t 扫过均值到观测值的距离。",
            "tolerance": 1e-8,
        },),
        program_builder=_build_z_score_program,
        priority=20,
    ),
    RecipeSpec(
        id="prob_normal_distribution",
        discipline="probability",
        default_title="正态分布与累积概率",
        default_summary="调节均值 μ、标准差 σ 与截断点，观察概率密度曲线形态与累积概率变化。",
        keywords=("正态分布", "高斯分布", "概率密度", "期望", "方差", "标准差", "置信区间", "中心极限定理", "gaussian", "normal distribution", "probability"),
        formula_hints=("n(", "μ", "σ", "p(x", "pdf", "cdf"),
        params_factory=_normal_params,
        presets=(
            {"id": "standard", "label": "标准正态 N(0,1)", "params": {"mu": 0, "sigma": 1, "z_bound": 1}},
            {"id": "sharp", "label": "高瘦分布", "params": {"mu": 0.5, "sigma": 0.5, "z_bound": 1.5}},
            {"id": "wide", "label": "宽平分布", "params": {"mu": -0.5, "sigma": 1.8, "z_bound": 1.96}},
        ),
        timeline={
            "duration_s": 5,
            "stops": [
                {"t": 0.0, "label": "分布左尾起点"},
                {"t": 0.5, "label": "扫过均值附近高密度区"},
                {"t": 1.0, "label": "到达目标截断分位点"},
            ],
        },
        explain=("μ 控制钟形曲线的位置，σ 控制曲线的宽度", "截断上限 z 使用原坐标，动画终点的左尾概率是 Φ((z−μ)/σ)"),
        math_checks=({
            "key": "probability",
            "formula": "(1 + erf(((1-t)*(mu-4*sigma) + t*z_bound-mu)/(sigma*sqrt(2))))/2",
            "source": "原页给出正态分布的均值与标准差；按标准化后的正态累积分布重算阴影概率。",
            "tolerance": 2e-7,
        },),
        program_builder=_build_prob_normal_program,
        priority=18,
    ),
    RecipeSpec(
        id="ode_damped_oscillator",
        discipline="ode",
        default_title="二阶阻尼微分方程相态响应",
        default_summary="调节阻尼比 ζ 与固有频率 ω0，直观区分欠阻尼、临界阻尼与过阻尼解曲线。",
        keywords=("微分方程", "常微分", "阻尼", "谐振", "振子", "欠阻尼", "过阻尼", "临界阻尼", "共振", "ode", "damped", "oscillator"),
        formula_hints=("x''", "\\ddot{x}", "dy/dx", "ζ", "ω"),
        params_factory=_ode_params,
        presets=(
            {"id": "under", "label": "欠阻尼振荡", "params": {"zeta": 0.2, "omega": 2.2}},
            {"id": "critical", "label": "临界阻尼", "params": {"zeta": 1.0, "omega": 2.0}},
            {"id": "over", "label": "过阻尼缓降", "params": {"zeta": 1.7, "omega": 2.0}},
        ),
        timeline={
            "duration_s": 6,
            "stops": [
                {"t": 0.0, "label": "初始位移释放"},
                {"t": 0.5, "label": "观察包络衰减与振荡周期"},
                {"t": 1.0, "label": "趋于稳态平衡点"},
            ],
        },
        explain=("当 ζ < 1 时呈指数包络衰减振荡；ζ = 1 为最快无过冲回归的临界阻尼", "衰减速率由 ζω0 决定"),
        math_checks=({"key": "decay_rate", "formula": "zeta * omega", "source": "包络衰减率 = ζω0", "tolerance": 1e-4},),
        program_builder=_build_ode_damped_program,
        priority=17,
    ),
    RecipeSpec(
        id="calculus_integral_derivative",
        discipline="calculus",
        default_title="导数切线与定积分面积联动",
        default_summary="拖动积分上限或调节曲率，同时观察切线瞬时斜率与曲边梯形定积分面积。",
        keywords=("导数", "切线", "微分", "定积分", "不定积分", "微积分", "黎曼和", "牛顿莱布尼茨", "derivative", "integral", "calculus"),
        formula_hints=("∫", "dx", "f'(x)", "lim"),
        params_factory=_calculus_params,
        presets=(
            {"id": "gentle", "label": "平缓曲线", "params": {"k": 0.5, "x0": 1.6}},
            {"id": "steep", "label": "陡峭增长", "params": {"k": 1.6, "x0": 1.8}},
        ),
        timeline={
            "duration_s": 5,
            "stops": [
                {"t": 0.0, "label": "积分起点 x = 0"},
                {"t": 0.5, "label": "曲边阴影与切线同步推进"},
                {"t": 1.0, "label": "积分上限与累计面积"},
            ],
        },
        explain=("切线斜率反映函数在当前点的瞬时变化率 f'(x)", "绿色阴影面积即区间 [0, x] 上的定积分值"),
        math_checks=({"key": "slope_end", "formula": "0.8 * k * x0", "source": "f'(x0) = 0.8 k x0", "tolerance": 1e-4},),
        program_builder=_build_calculus_program,
        priority=15,
    ),
    RecipeSpec(
        id="algo_graph_traversal",
        discipline="algorithms",
        default_title="图论路径与最小生成树分步",
        default_summary="调节关键边权重并播放时间轴，观察贪心选边与并查集判环如何构建最优连通路径。",
        keywords=("最小生成树", "kruskal", "prim", "dijkstra", "最短路", "图论", "深度优先", "广度优先", "dfs", "bfs", "二叉树", "拓扑排序"),
        formula_hints=("g=(v,e)", "o(e log", "mst"),
        params_factory=_graph_params,
        presets=(
            {"id": "prefer_ab", "label": "A-B 变短", "params": {"w_ab": 1, "w_cd": 8}},
            {"id": "prefer_cd", "label": "C-D 变短", "params": {"w_ab": 9, "w_cd": 2}},
        ),
        timeline={
            "duration_s": 6,
            "stops": [
                {"t": 0.0, "label": "初始化全部候选边"},
                {"t": 0.5, "label": "按权升序判环选入"},
                {"t": 1.0, "label": "完整生成树路径"},
            ],
        },
        explain=("算法按边权从小到大扫描，仅选入不会形成环路的边", "改变任意边权可实时触发最优边集重算"),
        math_checks=(),
        program_builder=_build_algo_graph_program,
        priority=16,
    ),
    RecipeSpec(
        id="algo_sorting_array",
        discipline="algorithms",
        default_title="数组排序比较与交换过程",
        default_summary="观察相邻元素比较、交换与有序区逐步扩展的完整排序过程。",
        keywords=("排序", "冒泡", "快速排序", "归并排序", "插入排序", "堆排序", "数组", "栈", "队列", "二分查找", "quicksort", "sorting"),
        formula_hints=("o(n log n)", "o(n^2)", "a[i]"),
        params_factory=_sort_params,
        presets=(
            {"id": "default", "label": "默认样本", "params": {"scale": 1.0, "offset": 0}},
            {"id": "spread", "label": "拉开差距", "params": {"scale": 1.4, "offset": 6}},
        ),
        timeline={
            "duration_s": 6,
            "stops": [
                {"t": 0.0, "label": "未排序原始数组"},
                {"t": 0.5, "label": "比较交换构建有序区"},
                {"t": 1.0, "label": "全部元素有序就位"},
            ],
        },
        explain=("橙色高亮当前比较对，青色表示已就位的有序元素", "每趟扫描将当前最大元素冒泡到右端"),
        math_checks=(),
        program_builder=_build_algo_sorting_program,
        priority=15,
    ),
    RecipeSpec(
        id="circuit_rc_ohms",
        discipline="circuit",
        default_title="RC 电路充放电与时间常数",
        default_summary="调节电阻 R、电容 C 与电源电压，观察时间常数 τ=RC 如何决定充放电快慢。",
        keywords=("电路", "电阻", "电容", "电感", "欧姆定律", "基尔霍夫", "rc电路", "充放电", "时间常数", "circuit", "resistor", "capacitor"),
        formula_hints=("v=ir", "τ=rc", "u=ir"),
        params_factory=_circuit_params,
        presets=(
            {"id": "fast", "label": "快速充电", "params": {"R": 2.0, "C": 0.5, "V0": 12.0}},
            {"id": "slow", "label": "缓慢充电", "params": {"R": 10.0, "C": 2.0, "V0": 12.0}},
        ),
        timeline={
            "duration_s": 5,
            "stops": [
                {"t": 0.0, "label": "开关闭合瞬间 t = 0"},
                {"t": 0.5, "label": "电容指数爬升阶段"},
                {"t": 1.0, "label": "稳态充电完成"},
            ],
        },
        explain=("时间常数 τ = RC 越大，充电越缓慢", "经过 1τ 时电容电压达到稳态的 63.2%"),
        math_checks=({"key": "tau", "formula": "R * C", "source": "时间常数 τ = R·C", "tolerance": 1e-4},),
        program_builder=_build_circuit_rc_program,
        priority=16,
    ),
    RecipeSpec(
        id="physics_projectile_force",
        discipline="physics",
        default_title="抛体运动轨迹与受力分解",
        default_summary="调节初速度与发射角，实时观察抛物线轨迹、最大射程与质点受力方向。",
        keywords=("抛体", "平抛", "斜抛", "抛物线轨迹", "水平射程", "发射角", "projectile", "trajectory"),
        formula_hints=("v_0^2", "1/2gt", "sin 2θ"),
        params_factory=_physics_params,
        presets=(
            {"id": "opt45", "label": "45° 最远射程", "params": {"v0": 25, "angle": 45}},
            {"id": "high70", "label": "70° 高抛", "params": {"v0": 25, "angle": 70}},
            {"id": "low25", "label": "25° 平射", "params": {"v0": 25, "angle": 25}},
        ),
        timeline={
            "duration_s": 5,
            "stops": [
                {"t": 0.0, "label": "起点发射瞬间"},
                {"t": 0.5, "label": "到达最高点 (vy = 0)"},
                {"t": 1.0, "label": "落地总射程"},
            ],
        },
        explain=("不计空气阻力时 45° 发射角获得最大水平射程", "飞行全程仅受竖直向下的恒定重力 mg"),
        math_checks=(),
        program_builder=_build_physics_projectile_program,
        priority=14,
    ),
    RecipeSpec(
        id="dl_attention_softmax",
        discipline="deep_learning",
        default_title="注意力 Softmax 与温度调节",
        default_summary="调节温度 τ 与焦点打分增益，观察注意力权重分布从尖锐到平滑的演化。",
        keywords=("softmax", "注意力", "attention", "transformer", "logits", "温度系数", "交叉熵", "神经网络", "梯度下降", "深度学习"),
        formula_hints=("softmax", "q k^t", "e^{z"),
        params_factory=_dl_params,
        presets=(
            {"id": "sharp", "label": "低温聚焦", "params": {"temp": 0.35, "boost": 1.2}},
            {"id": "balanced", "label": "默认均衡", "params": {"temp": 1.0, "boost": 1.0}},
            {"id": "smooth", "label": "高温平滑", "params": {"temp": 2.6, "boost": 1.0}},
        ),
        timeline={
            "duration_s": 5,
            "stops": [
                {"t": 0.0, "label": "原始打分向量 Logits"},
                {"t": 0.5, "label": "按温度 τ 缩放并取指数"},
                {"t": 1.0, "label": "归一化注意力概率分布"},
            ],
        },
        explain=("温度 τ 越低，权重越向最大分集中（熵减小）", "所有注意力权重之和恒等于 1"),
        math_checks=(),
        program_builder=_build_dl_softmax_program,
        priority=16,
    ),
)

RECIPE_BY_ID: dict[str, RecipeSpec] = {spec.id: spec for spec in RECIPE_CATALOG}


@dataclass(frozen=True)
class RouteDecision:
    recipe: RecipeSpec | None
    score: float
    matched_signals: tuple[str, ...]
    slots: dict[str, Any]
    used_deck_hint: bool = False


_NAVIGATION_HEADING = re.compile(
    r"(?:封面|(?:课程)?目录|章节导读|致谢|谢谢(?:观看|聆听)?|感谢(?:观看|聆听)|一张图看完|"
    r"cover(?: page)?|(?:table of )?contents|the whole map|(?:course )?outline|agenda|(?:chapter|section)\s+\d+|"
    r"acknowledg(?:e)?ments|thank you|thanks(?: for (?:listening|watching))?)(?:\s*[:：!！].*)?",
    re.IGNORECASE,
)
_PAGE_LABEL = re.compile(r"(?:(?:pdf\s*)?第\s*\d+\s*页|(?:page|slide|pdf)\s+\d+|\d+\s*(?:/\s*\d+)?)", re.IGNORECASE)


def is_navigation_page(context: Mapping[str, Any]) -> bool:
    title = str(context.get("page_title") or "").strip()
    body_lines = (line.strip() for line in str(context.get("page_text") or "").splitlines())
    opening = next((line for line in body_lines if line and not _PAGE_LABEL.fullmatch(line)), "")
    return bool(_NAVIGATION_HEADING.fullmatch(title) or _NAVIGATION_HEADING.fullmatch(opening))


def has_page_lab_evidence(context: Mapping[str, Any]) -> bool:
    """Use actual page text or diagram structure, excluding import placeholders and deck metadata."""
    if context.get("figure_summary") or context.get("relations_summary"):
        return True
    deck_title = " ".join(str(context.get("material_title") or "").lower().split()).removesuffix(".pptx").removesuffix(".pdf")
    text = f"{context.get('page_title') or ''}\n{context.get('page_text') or ''}"
    for line in text.splitlines():
        content = " ".join(line.lower().split())
        if content and content != deck_title and not _PAGE_LABEL.fullmatch(content) and any(char.isalnum() for char in content):
            return True
    return False


def route_page_recipe(
    context: Mapping[str, Any],
    *,
    deck_hint: Mapping[str, Any] | None = None,
) -> RouteDecision:
    """第一层路由：基于标题、正文、公式特征与同课件相邻页提示，判定命中的学科配方。"""
    title_low = str(context.get("page_title") or "").lower()
    body_low = str(context.get("page_text") or "").lower()
    slots = extract_page_slots(context)
    if is_navigation_page(context) or not has_page_lab_evidence(context):
        return RouteDecision(None, 0.0, (), slots)
    # Text imported from PPT may use a small section label as its first text node.
    opening_lines = [line for line in body_low.splitlines() if line.strip()][:3]
    headings = [re.sub(r"^\s*\d+\s*[·.、]\s*", "", line.strip()) for line in [title_low, *opening_lines]]
    recipe_headings = {
        "linalg_transform_order": r"矩阵乘矩阵|矩阵乘法|matrix multiplication|变换次序",
        "linalg_matrix_addition": r"矩阵加法|矩阵相加|matrix addition",
        "linalg_svd_steps": r"奇异值分解|svd\b|singular value decomposition",
        "linalg_determinant": r"(?:矩阵的)?行列式|determinant\b",
        "linalg_matrix_transform": r"矩阵乘向量|矩阵变换|线性变换|matrix-vector|linear transformation",
    }
    matrix_topic = next((recipe_id for heading in headings
                         for recipe_id, pattern in recipe_headings.items()
                         if re.match(pattern, heading)), None)
    other_matrix_topic = any(re.match(r"特征向量|特征值|特征分解|维度|秩\b|求逆|条件数|换基", heading) for heading in headings)
    transform_example = not other_matrix_topic and "matrix" in slots and any(
        phrase in body_low for phrase in ("线性变换", "矩阵变换", "作用在向量", "作用在单位正方形", "linear transformation")
    )
    order_comparison = (
        any(phrase in body_low for phrase in ("先转再拉", "先旋转再拉伸"))
        and any(phrase in body_low for phrase in ("先拉再转", "先拉伸再旋转"))
    )

    best_spec: RecipeSpec | None = None
    best_score = 0.0
    best_signals: list[str] = []
    used_hint = False

    hint_recipe_id = str((deck_hint or {}).get("recipe_id") or "")
    hint_discipline = str((deck_hint or {}).get("discipline") or "")

    for spec in RECIPE_CATALOG:
        if spec.id in recipe_headings:
            if matrix_topic is not None and spec.id != matrix_topic:
                continue
            if matrix_topic is None and not (
                (spec.id == "linalg_transform_order" and order_comparison)
                or (spec.id == "linalg_matrix_transform" and transform_example)
            ):
                continue
        if spec.id == "statistics_z_score" and not (
            any(cue in title_low for cue in spec.keywords)
            or re.search(r"\bz\s*=\s*(?:\(\s*)?(?:observation|观测值)\s*[-−]\s*(?:mean|均值)", body_low)
        ):
            continue
        if spec.id == "causal_exponential_fourier":
            signal = re.sub(r"\s+", "", unicodedata.normalize("NFKC", body_low))
            if not re.search(r"e\^?\(?[-−][\da-z.]*t\)?u\(t\)", signal) and "因果指数信号" not in signal:
                continue
        if spec.id == "interpolation_uniqueness" and not all(cue in body_low for cue in spec.keywords):
            continue
        if spec.id == "newton_second_law":
            if not re.search(r"f\s*=\s*m\s*a", body_low) or not any(
                    cue in body_low for cue in ("spring scale", "marble")):
                continue
        if spec.id == "physics_projectile_force" and re.search(
            r"平抛|horizontal(?:ly)? launch|\bkm\s*[/／]\s*h\b", title_low + "\n" + body_low,
        ):
            # 固定实验从地面斜抛，速度滑块以 m/s 为单位。
            continue
        if spec.id == "calculus_integral_derivative" and re.search(
            r"[二三多]重积分|曲面积分|体积分|(?:double|triple|multiple|surface|volume)\s+integral|[∬∭]|∫\s*∫|\\int\s*\\int",
            title_low + "\n" + body_low,
        ):
            continue
        if spec.id == "mod8_reversible_counter":
            compact = re.sub(r"\s+", "", body_low)
            if "t触发器" not in compact or ("模8" not in compact and "可逆计数器" not in compact):
                continue
        if spec.id == "sequence_lock_fsm" and "时序锁" not in body_low:
            continue
        if spec.id == "cluster_segmentation" and not any(
                cue in body_low for cue in ("market segmentation", "computing clusters", "clustering")):
            continue
        if spec.id == "porter_five_forces" and not ("porter" in body_low and "five forces" in body_low):
            continue
        if spec.id == "airline_cost_squeeze":
            if not ("fuel" in body_low and "fare" in body_low and ("labor" in body_low or "labour" in body_low)):
                continue
        if spec.id == "fourier_impulse_pair":
            if "unit-impulse" not in body_low or "fourier" not in body_low:
                continue
        score = 0.0
        signals: list[str] = []
        if spec.id == matrix_topic:
            score += 12.0
            signals.append("topic:page_heading")
        if spec.id == "statistics_z_score":
            score += 10.0
            signals.append("topic:standardized_score")
        for kw in spec.keywords:
            kw_low = kw.lower()
            if kw_low in title_low:
                score += 4.5
                signals.append(f"title:{kw}")
            elif kw_low in body_low:
                score += 2.2
                signals.append(f"body:{kw}")
        for fh in spec.formula_hints:
            if fh.lower() in body_low or fh.lower() in title_low:
                score += 2.5
                signals.append(f"formula:{fh}")
        # 抽到特定结构化槽位直接加分
        if spec.id == "linalg_matrix_transform" and "matrix" in slots:
            score += 6.0
            signals.append("slot:matrix2x2")
        if spec.id == "prob_normal_distribution" and ("mu" in slots or "sigma" in slots):
            score += 4.5
            signals.append("slot:normal_params")
        if spec.id == "circuit_rc_ohms" and ("R" in slots or "C" in slots):
            score += 4.0
            signals.append("slot:rc")
        if spec.id == "ode_damped_oscillator" and ("zeta" in slots or "omega" in slots):
            score += 4.0
            signals.append("slot:ode")

        if score < 4.0:
            continue
        # 相邻页只参与已符合本页证据的配方排序。
        is_hint_boost = False
        if spec.id == hint_recipe_id or (
            spec.id not in recipe_headings and hint_discipline and spec.discipline == hint_discipline
        ):
            score += 1.6
            is_hint_boost = True

        # 用 priority 打破平局（例如同时出现“矩阵”和“SVD”时优先 SVD 配方）
        weighted = score + spec.priority * 0.02
        if weighted > best_score:
            best_score = weighted
            best_spec = spec
            best_signals = signals
            used_hint = is_hint_boost

    # 应用同课件偏好覆写（仅在不覆盖本页显式抽取槽位的前提下）
    overrides = (deck_hint or {}).get("param_overrides")
    if best_spec is not None and best_spec.id == hint_recipe_id and isinstance(overrides, Mapping):
        slots["deck_overrides"] = dict(overrides)

    return RouteDecision(
        recipe=best_spec,
        score=round(best_score, 2),
        matched_signals=tuple(best_signals[:8]),
        slots=slots,
        used_deck_hint=used_hint,
    )


def build_recipe_skeleton_lab(
    spec: RecipeSpec,
    context: Mapping[str, Any],
    slots: Mapping[str, Any],
) -> dict[str, Any]:
    """零模型延迟合成配方骨架实验（可直接展示，后续由轻量模型补齐本页定制标题/讲解）。"""
    params = spec.params_factory(slots)
    # 若有同课件用户偏好且本页未显式抽到对应槽位，则温和套用偏好
    extracted = set(slots.get("extracted_keys") or [])
    overrides = slots.get("deck_overrides") if isinstance(slots.get("deck_overrides"), Mapping) else {}
    for p in params:
        pid = p["id"]
        if pid not in extracted and pid in overrides:
            p["default"] = round(_clamp(float(overrides[pid]), p["min"], p["max"]), 4)

    page_title = str(context.get("page_title") or "").strip()
    title = spec.default_title
    if page_title and 2 <= len(page_title) <= 22 and not re.match(r"^第\s*\d+\s*页$", page_title):
        title = page_title
    data_origin = str(slots.get("data_origin") or "sample")
    if spec.id == "linalg_matrix_addition" or (spec.id == "linalg_determinant" and "matrix" not in slots):
        data_origin = "sample"

    return {
        "title": title,
        "summary": spec.default_summary,
        "params": params,
        "public_params": [p["id"] for p in params],
        "presets": [dict(pr) for pr in spec.presets],
        "timeline": {
            "duration_s": spec.timeline["duration_s"],
            "stops": [dict(s) for s in spec.timeline["stops"]],
        },
        "explain": list(spec.explain),
        "math_checks": [dict(m) for m in spec.math_checks],
        "program": spec.program_builder(slots),
        "recipe_id": spec.id,
        "data_origin": data_origin,
    }


__all__ = [
    "RECIPE_BY_ID",
    "RECIPE_CATALOG",
    "RecipeSpec",
    "RouteDecision",
    "build_recipe_skeleton_lab",
    "clear_deck_recipe_context",
    "extract_page_slots",
    "get_deck_recipe_hint",
    "remember_deck_recipe_context",
    "route_page_recipe",
]
