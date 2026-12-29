"""Exchange-published A-share sessions. Never extrapolate into an unreviewed year."""
from bisect import bisect_left, bisect_right
from datetime import date, timedelta

SOURCES_2026 = [
    'https://www.sse.com.cn/disclosure/announcement/general/c/c_20251222_10802507.shtml',
    'https://www.szse.cn/disclosure/notice/general/t20251222_618087.html',
    'https://www.bse.cn/important_news/200027428.html',
]
SOURCES_2027 = [
    'https://www.sse.com.cn/disclosure/announcement/general/c/c_20261223_10841920.shtml',
    'https://www.szse.cn/disclosure/notice/general/t20261223_624535.html',
    'https://www.bse.cn/important_news/200030305.html',
]
SOURCES = SOURCES_2026 + SOURCES_2027
CLOSED_2026 = [('01-01','01-03'),('02-15','02-23'),('04-04','04-06'),('05-01','05-05'),
               ('06-19','06-21'),('09-25','09-27'),('10-01','10-07')]
CLOSED_2027 = [('01-01','01-03'),('02-05','02-13'),('04-03','04-05'),('05-01','05-05'),
               ('06-09','06-09'),('09-15','09-15'),('10-01','10-07')]
CLOSED = CLOSED_2026  # Legacy single-year import.
CLOSURES = {2026: CLOSED_2026, 2027: CLOSED_2027}
YEAR_SOURCES = {2026: SOURCES_2026, 2027: SOURCES_2027}
FIRST_DAY = f'{min(CLOSURES)}-01-01'
LAST_DAY = f'{max(CLOSURES)}-12-31'


def _sessions():
    day = date.fromisoformat(FIRST_DAY)
    while day.isoformat() <= LAST_DAY:
        md = day.isoformat()[5:]
        if day.weekday() < 5 and not any(lo <= md <= hi for lo, hi in CLOSURES[day.year]):
            yield day.isoformat()
        day += timedelta(days=1)


# Reuse the immutable axis across thousands of stocks, returning independent lists.
_AXIS = tuple(_sessions())


def sessions(start, end):
    a, b = date.fromisoformat(start), date.fromisoformat(end)
    if a.year not in CLOSURES or b.year not in CLOSURES or b < a:
        raise ValueError('OFFICIAL_CALENDAR_YEAR_UNAVAILABLE')
    return list(_AXIS[bisect_left(_AXIS, a.isoformat()):bisect_right(_AXIS, b.isoformat())])


def last_ten(as_of):
    values = sessions(FIRST_DAY, as_of)
    if len(values) < 10 or values[-1] != as_of:
        raise ValueError('TEN_COMPLETED_SESSIONS_REQUIRED')
    return values[-10:]
