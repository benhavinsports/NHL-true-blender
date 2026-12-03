"""Regression checks for Original goal evidence, not historical predictions."""
from copy import deepcopy
from datetime import datetime, timezone

from nhl_true_blender_engine.engine import (
    EXECUTION_ORDER, challenger_proof, execute, _dominates,
)
from nhl_true_blender_engine.official_defense_coverage import make_coverage
from nhl_true_blender_engine.semantic_certification import credited_defense_route
from nhl_true_blender_engine.storage import open_db
from nhl_true_blender_engine.tests.test_end_to_end_contract import ev, fixture, DATE
from nhl_true_blender_engine.tests.test_g105_dated_opportunity_proof import (
    _comparison, _set_recent_lane,
)


def concession():
    return {
        'gameCount': 8, 'peerTeamsCompared': 8,
        'creditedGoalEvents': [{'gameId':'1081','eventId':'71',
            'goalieId':'801','shooterId':'600','date':'2026-11-27',
            'sourceUrl':'https://api-web.nhle.com/v1/gamecenter/1081/play-by-play'}],
        'creditedGoalConcessionsReviewed': True,
        'creditedGoalsPerGame': 1/8, 'peerMedianCreditedGoalsPerGame': 0,
        'positiveConcessionBases':['CREDITED_GOALS_AGAINST_PEER'],
    }


def test_positive_g9_requires_exact_attributed_pregame_event():
    row=concession()
    assert credited_defense_route(row,'2026-12-03')
    assert not credited_defense_route(row,'2026-11-27')
    row['creditedGoalEvents'][0]['goalieId']=None
    assert not credited_defense_route(row,'2026-12-03')
    assert not credited_defense_route(
        {'attemptsAgainst': 90,'positiveConcessionBases':['ATTEMPTS_AGAINST_PEER']},
        '2026-12-03')


def test_complete_integrated_path_does_not_accept_legacy_volume_green():
    games=fixture()
    for g in games['games'] if isinstance(games,dict) else games:
        # Both real competitors retained; existing volume proxy must not
        # produce a certified card through any path.
        assert len(g["rosters"][g["away"]]["data"]["players"])>=2
    snapshot=games if isinstance(games,dict) else {'games':games}
    result=execute(open_db(':memory:'),snapshot,DATE,'PROJECTED',now=datetime.now(timezone.utc))
    assert not result.get('card')
    assert result['gateExecutionOrder']==EXECUTION_ORDER
    assert result['missingByGate']['G9']>0


def test_g105_higher_same_lane_shot_rate_is_not_a_defeated_finisher():
    a,b=_comparison()
    _set_recent_lane(a,[12,11],[1,1])
    _set_recent_lane(b,[2,1],[1,1])
    separated,rows=challenger_proof(a,[a,b],{'slot':{}},{'slot'})
    assert not separated
    assert len(rows)==1
    assert rows[0]['status']=='NO_DECISIVE_ROUTE_SEPARATION'


def test_g16_no_shot_or_source_status_tie_break():
    basis='G9_CREDITED_GOALS_VS_PEERS'
    assert not _dominates(('same|'+basis,.8,{basis:.125},2,2),
                          ('same|'+basis,.4,{basis:.125},1,1))
    assert not _dominates(('same|ATTEMPTS',.8,{'ATTEMPTS':3},2,2),
                          ('same|ATTEMPTS',.4,{'ATTEMPTS':2},1,1))
    assert _dominates(('same|'+basis,.8,{basis:.25},2,2),
                      ('same|'+basis,.4,{basis:.125},1,1))


def test_g9_collector_ignores_attempts_and_emits_goal_witness(monkeypatch):
    written=[]
    monkeypatch.setattr('nhl_true_blender_engine.official_defense_coverage.ingest',
                        lambda con, row: written.append(row))
    meta={}
    events=[]
    for team in range(1,9):
        for week in range(1,7):
            gid=f'{team}{week}'
            meta[gid]=dict(awayTeamId='10',awayAbbrev='AAA',
                           homeTeamId=str(team),homeAbbrev='T'+str(team))
            for idx in range(1,25 if team==1 else 2):
                events.append(dict(type='shot-on-goal',x=81,y=0,gameId=gid,
                    date=f'2026-11-{week:02d}',eventId=str(idx),ownerTeamId='10',
                    shooterId='70',goalieId=str(team),shotType='wrist',
                    sourceUrl=f'https://api-web.nhle.com/v1/gamecenter/{gid}/play-by-play'))
    game={'id':'17','away':'AAA','home':'T1'}
    snap={'games':[game]}
    make_coverage(None,snap,'2026-12-03','PROJECTED',events,meta)
    proof=next(r['payload'] for r in written if r['payload']['defendingTeam']=='T1')
    assert proof['greenWeakZones']==[]
    tied=deepcopy(events)
    tied[0]['type']='goal'
    make_coverage(None,snap,'2026-12-03','PROJECTED',tied,meta)
    proof=[r['payload'] for r in written if r['payload']['defendingTeam']=='T1'][-1]
    assert 'Low Slot' in proof['greenWeakZones']
    row=proof['zoneConcessions']['Low Slot']
    assert credited_defense_route(row,'2026-12-03')
    assert len(row['creditedGoalEvents'])==1


def test_credited_goal_evidence_traverses_original_g0_through_frozen_g18():
    """An affirmative integrated contract, not a prediction or live replay."""
    from datetime import timedelta
    from nhl_true_blender_engine.storage import get_card

    sample=fixture()
    for game in sample['games']:
        team=game['away']
        # Officially scratched alternative in this deterministic fixture;
        # never let a larger sample arbitrarily break a live same-lane tie.
        rival=game['rosters'][team]['data']['players'][1]
        rival['availability']='SCRATCHED'
        rival['availabilitySource']=ev({'status':'SCRATCHED'})
        defense=game['coverage'][team]['data']
        defense['comparison']='RECENT_OPPONENT_CREDITED_GOAL_ORIGIN_RATE_PER_GAME_VS_OTHER_TEAM_MEDIAN'
        defense['zoneConcessions']['slot']=concession()
    conn=open_db(':memory:')
    try:
        before=datetime.now(timezone.utc)
        result=execute(conn,sample,DATE,'CONFIRMED',now=before)
        assert result['g0Directions']==6
        assert result['eligibleSkaterRows']==6  # all candidates reviewed
        assert result['gateExecutionOrder']==EXECUTION_ORDER
        assert result['card'] is not None, result['errors']
        legs=result['card']['current_legs']
        assert {leg['playerId'] for leg in legs}=={'100','110','120'}
        assert len({leg['gameId'] for leg in legs})==3
        assert all(leg['path']=='PRIMARY' for leg in legs)
        assert conn.execute("select count(*) from gates where gate='G18' and disposition='PASS'").fetchone()[0]==3
        old=get_card(conn,DATE)
        changed=deepcopy(sample)
        changed['games'][0]['rosters']['A0']['data']['players'][0]['availability']='SCRATCHED'
        execute(conn,changed,DATE,'CONFIRMED',now=before+timedelta(days=16))
        frozen=get_card(conn,DATE)
        assert frozen['revision']==old['revision']
        assert frozen['current_legs']==old['current_legs']
    finally:
        conn.close()
