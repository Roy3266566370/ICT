import pytest
from pptx import Presentation
from pptx.chart.data import BubbleChartData, CategoryChartData, XyChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.oxml.ns import qn
from pptx.util import Pt

from app.documents.pptx_export import _chart
from app.parsers.pptx_parser import _chart_data


@pytest.mark.parametrize('kind, factory, rows', [
    (XL_CHART_TYPE.XY_SCATTER, XyChartData, [(2, 30), (11, 45)]),
    (XL_CHART_TYPE.BUBBLE, BubbleChartData, [(2, 30, 5), (11, 45, 9)]),
])
def test_xy_chart_keeps_numeric_coordinates_through_export(kind, factory, rows):
    deck = Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[6])
    box = tuple(map(Pt, (0, 0, 100, 100)))
    data = factory()
    series = data.add_series('Measurements')
    for row in rows:
        series.add_data_point(*row)
    shape = slide.shapes.add_chart(kind, *box, data)
    parsed, error = _chart_data(shape)
    assert error is None
    assert parsed['categories'] == ['2', '11']
    assert parsed['series'][0]['x_values'] == [2, 11]
    assert parsed['series'][0]['y_values'] == [30, 45]
    if kind == XL_CHART_TYPE.BUBBLE:
        assert parsed['series'][0]['bubble_sizes'] == [5, 9]
    assert _chart_data(_chart(slide.shapes, box, parsed, None))[0] == parsed


def test_pie_3d_uses_cached_ooxml_data():
    deck = Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[6])
    data = CategoryChartData()
    data.categories = ['Travel', 'Fuel']
    data.add_series('Cost', [12, 6])
    shape = slide.shapes.add_chart(XL_CHART_TYPE.PIE, *map(Pt, (0, 0, 100, 100)), data)
    shape.chart._chartSpace.xpath('.//c:pieChart')[0].tag = qn('c:pie3DChart')
    parsed, error = _chart_data(shape)
    assert error is None
    assert parsed['chart_type'] == 'PIE'
    assert parsed['categories'] == ['Travel', 'Fuel']
    assert parsed['series'] == [{'name': 'Cost', 'values': [12, 6]}]
