"""Seed editable slides for presentations created without an upload."""

import json
from functools import lru_cache
from pathlib import Path
from uuid import uuid4

from ..settings import REPO_ROOT
from .store import _create

THEME_CATALOG = json.loads((REPO_ROOT / 'contracts' / 'deck-themes.json').read_text(encoding='utf-8'))
THEMES = THEME_CATALOG['themes']
CATALOG = json.loads(Path(__file__).with_name('deck_templates.json').read_text(encoding='utf-8'))
TEMPLATES = CATALOG['templates']
LAYOUTS = {'blank':'blank', 'cover':'cover', 'compare':'two-column', 'experiment':'text-plugin'}


def _design_page(page, spec, title, template_name, theme):
    """Build editable native nodes on a 960 x 540 grid, reflowed for 4:3."""
    kind = spec['kind']
    if kind == 'blank':
        return
    sx = page['width'] / 960
    palette, fonts = theme['palette'], theme['fonts']
    number = page['page_no']

    def add(node_kind, name, x, y, w, h, style, text='', **extra):
        # IDs only need to be unique inside a page; keep previews stable.
        node_id = f'u_tpl_{number}_{len(page["nodes"])+1}'
        node = _create(page, node_id, {
            'type':node_kind, 'name':name, 'text':text, 'style':style,
            'x':x*sx, 'y':y, 'width':w*sx, 'height':h, **extra,
        })
        page['nodes'].append(node)

    def shape(x, y, w, h, fill='surface', stroke=None, form='rect'):
        add('shape','版式图形',x,y,w,h,{
            'fill':palette[fill] if fill else 'transparent',
            **({'stroke':palette[stroke], 'stroke_width':1} if stroke else {}),
        },shape=form)

    def text(name, value, x, y, w, h, size, color='text', heading=False, **style):
        add('text',name,x,y,w,h,{
            'font_size':round(size*(.88 if sx<1 else 1), 1), 'color':palette[color],
            'font_family':fonts['heading' if heading else 'body'], 'bold':heading, **style,
        },value)

    shape(44, 485, 872, 1, 'border')
    if kind == 'cover':
        text('页脚',template_name,44,499,420,22,14,'muted')
        motif = spec['motif']
        title_size = 55 if len(title)<=12 else 43 if len(title)<=28 else 28 if len(title)<=100 else 19
        if motif in ('signal','orbit'):
            page['background'] = {'kind':'gradient','gradient':{'angle':115,'stops':[
                {'position':0,'color':palette['background']}, {'position':1,'color':palette['surface']},
            ]}}
        if motif == 'folio':
            shape(44,61,872,386,'surface','border')
            shape(58,75,844,358,None,'secondary')
            text('封面分类',spec['label'],100,116,760,34,19,'muted',align='center')
            text('标题',title,100,152,760,170,title_size,'primary',True,align='center',vertical_align='middle')
            text('封面副标题',spec['subtitle'],100,327,760,46,24,align='center')
            shape(456,393,48,4,'accent')
            text('主题标记',spec['mark'],748,395,130,25,16,'muted',align='right')
            return
        if motif == 'orbit':
            for i in range(3):
                shape(55+i*30,112+i*30,274-i*60,274-i*60,None,'secondary','ellipse')
            shape(278,132,18,18,'accent',form='ellipse')
            text('主题标记',spec['mark'],64,210,256,88,69,'primary',True,align='center')
            shape(382,91,44,5,'accent')
            text('封面分类',spec['label'],382,109,534,36,19,'muted')
            text('标题',title,382,163,534,183,title_size,'primary',True,vertical_align='middle')
            text('封面副标题',spec['subtitle'],382,353,534,76,24)
            return
        if motif == 'bars':
            shape(44,306,872,139,'surface','border')
            for i, h in enumerate((34, 51, 72, 97)):
                shape(648+i*60,428-h,38,h,'accent' if i==3 else 'secondary')
            text('主题标记',spec['mark'],69,336,190,88,61,'primary',True)
            shape(44,84,44,5,'accent')
            text('封面分类',spec['label'],44,102,872,34,19,'muted')
            text('标题',title,44,141,872,155,title_size,'primary',True,vertical_align='middle')
            text('封面副标题',spec['subtitle'],259,337,360,92,24)
            return
        shape(630,82,286,341,'surface','border')
        if motif == 'grid':
            for i in range(1, 8):
                shape(630+i*35,83,1,339,'border')
            for i in range(1, 9):
                shape(631,82+i*37,284,1,'border')
            for i in range(5):
                shape(667+i*42,320-i*25,13,13,'accent' if i==4 else 'secondary',form='ellipse')
        else:
            for row in range(4):
                for col in range(7):
                    shape(658+34*col,272+33*row,9,9,
                          'accent' if 2<=col<=4 and 1<=row<=3 else 'secondary',form='ellipse')
        shape(44,91,44,5,'accent')
        text('封面分类',spec['label'],44,109,555,36,19,'muted')
        text('标题',title,44,167,554,175,title_size,'primary',True,vertical_align='middle')
        text('封面副标题',spec['subtitle'],44,356,550,76,26)
        text('主题标记',spec['mark'],650,146,246,88,63,'primary',True,align='center')
        return

    label = {'steps':'讲解目标','compare':'对照阅读','flow':'方法路径',
             'recap':'要点回顾','chart':'数据解读','experiment':'定象坊 / 互动实验'}[kind]
    text('版式分类',label,44,27,872,24,15,'muted')
    text('标题',spec['title'],44,58,872,57,37,'primary',True)
    if kind == 'experiment':
        shape(44,128,222,242,'surface','border')
        text('操作任务',spec['intro'],59,149,192,116,21)
        if spec.get('formula'):
            shape(59,269,32,3,'accent')
            text('公式',spec['formula'],59,287,192,72,19,'primary',True)
        plugin, plugin_title = spec['plugin']
        add('workshop_plugin','定象坊沙盘',282,120,634,268,{},viewer_editable=True,
            workshop_plugin={'template_kind':plugin,'title':plugin_title})
        shape(44,405,872,64,'surface','border')
        text('记录标签','观察记录',57,419,100,39,16,'primary',True)
        text('观察记录',spec['observation'],164,417,730,45,17)
        return

    text('导语',spec['intro'],44,119,872,61,22)
    if kind == 'chart':
        add('chart','示例图表',44,181,594,285,{},chart=spec['chart'])
        shape(656,181,260,285,'surface','border')
        shape(675,202,36,4,'accent')
        text('图表标注','读图结论',675,220,222,40,21,'primary',True)
        text('图表解读',spec['insight'],675,267,222,166,22)
    elif kind in ('compare','flow'):
        columns = len(spec['items'])
        w = (872-(columns-1)*18)/columns
        for i, (heading, body) in enumerate(spec['items']):
            x = 44+i*(w+18)
            shape(x,191,w,247,'surface','border')
            shape(x,191,w,5,'accent' if i==columns-1 else 'secondary')
            text('顺序标记',f'{i+1:02d}',x+19,218,w-38,31,17,'muted')
            text('卡片标题',heading,x+19,260,w-38,48,27,'primary',True)
            text('卡片正文',body,x+19,321,w-38,108,21)
            if kind == 'flow' and i < columns-1:
                shape(x+w-4,295,26,18,'secondary',form='rightArrow')
    else:
        for i, (heading, body) in enumerate(spec['items']):
            y = 183+i*92
            shape(44,y,872,78,'surface' if kind=='steps' else None,'border')
            text('要点序号',f'{i+1:02d}',60,y+22,56,38,22,'accent',True)
            text('要点标题',heading,128,y+21,169,44,23,'primary',True)
            text('要点正文',body,310,y+17,583,60,21)


@lru_cache(maxsize=80)
def template_preview(template_id, aspect_ratio='16:9', theme_id=None):
    entry = TEMPLATES[template_id]
    deck = create_native_deck(entry['title'], aspect_ratio, template_id, theme_id)
    specs = ([{'kind':'cover','title':'封面'}] if 'cover' in entry else []) + entry['pages']
    return {'theme':deck['theme'], 'pages':[
        {'label':spec['title'], 'interactive':spec['kind']=='experiment', 'page':page}
        for spec, page in zip(specs, deck['pages'], strict=True)
    ]}


@lru_cache(maxsize=1)
def template_catalog():
    templates = []
    for template_id, entry in TEMPLATES.items():
        preview = template_preview(template_id)
        templates.append({
            **{key:entry[key] for key in ('name','category','title','description','use_case','themes')},
            'id':template_id, 'page_count':len(preview['pages']),
            'interactive_count':sum(item['interactive'] for item in preview['pages']),
            'preview':{'theme':preview['theme'], 'pages':preview['pages'][:3]},
        })
    return {'recommended':CATALOG['recommended'], 'categories':CATALOG['categories'], 'templates':templates}


def create_native_deck(title, aspect_ratio, template_id, theme_id, outline=None):
    template = TEMPLATES[template_id]
    theme_id = theme_id or template['themes'][0]
    theme = {'id':theme_id, 'aspect_ratio':aspect_ratio, **THEMES[theme_id], 'fonts':THEME_CATALOG['fonts']}
    if not outline and 'cover' in template:
        theme['master'] = {'show_page_number':True, 'footer_text':template['name']}
    background, primary, accent, text, surface, border = (
        theme['palette'][key] for key in ('background','primary','accent','text','surface','border'))
    width, height = (720, 540) if aspect_ratio == '4:3' else (960, 540)
    pages = []
    specs = ([{'kind':'cover', **template['cover']}] if 'cover' in template else []) + template['pages']
    for page_no in range(1, len(outline or specs)+1):
        generated=outline[page_no-1] if outline else None
        layout=generated.layout_id if generated else LAYOUTS.get(specs[page_no-1]['kind'], 'lesson')
        page = {
            'page_no': page_no, 'id': f'p_{page_no}', 'source_page_no': None,
            'width': width, 'height': height, 'nodes': [], 'modified': True,
            'preparation': {'status': 'ready'}, 'background_color': background,
            'background_modified': True,
            'layout_id': layout, 'hide_master': layout in ('cover','section') or (layout=='blank' and 'master' in theme),
        }

        def add(kind, name, content, x, y, w, h, style, **extra):
            node = _create(page, f'u_{uuid4().hex}', {
                'type': kind, 'name': name, 'text': content,
                'x': x, 'y': y, 'width': w, 'height': h, 'style': style, **extra,
            })
            page['nodes'].append(node)

        if not generated:
            _design_page(page, specs[page_no-1], title, template['name'], theme)
        else:
            cover = layout in ('cover','section')
            add('shape', '主题装饰条', '', 54, 64, 72, 5, {'fill': accent})
            add('text', '标题', generated.title, 54, 112 if cover else 96, width - 108,
                168 if cover else 100, {'font_size': 46 if cover else 36, 'color': primary,
                                        'font_family':theme['fonts']['heading'], 'bold': True})
            points=[point.strip() for point in generated.points]
            split=layout in ('two-column','text-image','text-plugin')
            body_w=(width-128)/2 if split else width-108
            body_y=300 if cover else 210
            groups=[points[:3],points[3:]] if layout=='two-column' else [points]
            for column,items in enumerate(groups):
                if items:
                    add('text','正文','\n'.join('• '+point for point in items),54+column*(body_w+20),
                        body_y,body_w,height-body_y-36,{'font_size':17 if split else 20,'color':text,
                                                       'font_family':theme['fonts']['body']})
            if layout=='text-plugin':
                labels={'taylor-error':'泰勒展开与余项','la01-matrix-det-basis':'矩阵变换与基变换',
                        'projectile-drag':'抛体运动','biz-breakeven':'盈亏平衡'}
                kind=generated.template_kind or 'taylor-error'
                add('workshop_plugin','定象坊沙盘','',54+body_w+20,194,body_w,282,{},
                    workshop_plugin={'template_kind':kind,'title':labels[kind]},viewer_editable=True)
            elif layout=='text-image':
                add('shape','图片占位','',54+body_w+20,210,body_w,240,{'fill':surface,'stroke':border,'stroke_width':1})
        pages.append(page)
    return {
        'schema_version': '1.0', 'source_key': uuid4().hex, 'title': title, 'revision': 0,
        'structure_modified': True, 'pages': pages,
        'theme': theme,
    }
