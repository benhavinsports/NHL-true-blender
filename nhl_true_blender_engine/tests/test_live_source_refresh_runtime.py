"""Deployment sources are parallel, attributed, and never reuse a stale refresh."""
import asyncio
from unittest.mock import Mock

import requests

import deployment_sources
import run_true_blender as runner
from nhl_true_blender_engine import nhl_projected_goalies


def test_one_source_http_request_per_stage_refresh(monkeypatch):
    hits=[]
    reply=Mock()
    def fetch(url, **kwargs):
        hits.append(url)
        return reply
    monkeypatch.setattr(requests,'get',fetch)

    async def exercise():
        with deployment_sources.deployment_request_refresh():
            copies=await asyncio.gather(*(
                asyncio.to_thread(deployment_sources.get,'https://nhl.com/lineups')
                for _ in range(24)))
            assert all(x is reply for x in copies)
        with deployment_sources.deployment_request_refresh():
            await asyncio.to_thread(deployment_sources.get,'https://nhl.com/lineups')

    asyncio.run(exercise())
    assert hits==['https://nhl.com/lineups']*2


def test_all_source_adapters_run_concurrently_and_preserve_errors(monkeypatch):
    adapters={
        'secondary':'collect_secondary',
        'parsedLineups':'fetch_and_ingest_lineups',
        'additionalStructuredDeployment':'fetch_and_ingest_additional_deployment',
        'datedEdgehallaProjection':'collect_edgehalla_deployment',
        'officialNhlProjectedGoalies':'collect_nhl_projected_goalies',
        'datedGoalieProjections':'collect_dated_goalie_projections',
        'datedIndependentStartingGoalies':'collect_dfo_goalies',
        'officialPregameDressed':'collect_official_dressed',
    }

    async def exercise():
        entered=set()
        concurrent=asyncio.Event()
        def callback(name):
            async def adapter(*_):
                entered.add(name)
                if len(entered)==len(adapters):
                    concurrent.set()
                await concurrent.wait()
                if name=='additionalStructuredDeployment':
                    raise requests.ConnectionError('synthetic upstream failure')
                return {'status':'SOURCE_REVIEWED'}
            return adapter
        for name,attribute in adapters.items():
            owner=nhl_projected_goalies if name=='officialNhlProjectedGoalies' else runner
            monkeypatch.setattr(owner,attribute,callback(name))
        out=await asyncio.wait_for(runner.collect_live_deployment_sources(
            None, {'games':[]}, '2026-12-03', 'PROJECTED', None), 3)
        assert set(out)==set(adapters)
        assert out['additionalStructuredDeployment']['status']=='SOURCE_EXCEPTION'
        assert out['officialNhlProjectedGoalies']['status']=='SOURCE_REVIEWED'
        assert all(row['elapsedSeconds']>=0 for row in out.values())

    asyncio.run(exercise())


def test_g0_reuses_only_known_complete_prior_games_and_keeps_credited_goal_rows():
    from nhl_true_blender_engine.goalie_history_fallback import collect_goalie_pbp_fallback
    from nhl_true_blender_engine.historical_shots import extract_events
    from nhl_true_blender_engine.storage import open_db
    from nhl_true_blender_engine.tests.test_g0_pbp_collector_integration import FakeOfficialNHL, DATE
    import json

    async def exercise():
        fixture=FakeOfficialNHL()
        original=await fixture.play_by_play('200')
        original['data']['plays'][0]['details']['assist1PlayerId']=997
        # A shootingPlayerId is not the credited scorer when listed separately.
        original['data']['plays'][0]['details']['shootingPlayerId']=999
        known=extract_events(original,'200','2026-11-09')
        assert known[0]['creditedScorerId']=='998'
        assert known[0]['assistingPlayerIds']==['997']
        fixture.game_requests.clear()
        g={'id':'9999','date':DATE,'away':'AAA','home':'BBB',
           'goalies':{'AAA':[],'BBB':[{'sourceUrl':'https://nhl.com/preview',
            'observedAt':'2026-11-16T05:10:00Z','data':{'goalieId':'44',
            'team':'BBB','status':'EXPECTED'}}]},'rosters':{},'coverage':{}}
        db=open_db(':memory:')
        try:
            report=await collect_goalie_pbp_fallback(fixture,db,{'games':[g]},DATE,
                'PROJECTED',league_peer_events=known,complete_league_game_ids={'200'})
            assert report['reusedPreviouslyVerifiedOfficialPbpGames']==1
            assert report['historicalNhlGamesFetched']==4
            assert set(fixture.game_requests)=={'201','202','203','204'}
            row=db.execute("select payload from evidence where kind='GOALIE_PROFILE'").fetchone()
            goals=json.loads(row['payload'])['observedAreas']['Low Slot']['creditedConcessionEvents']
            matching=next(goal for goal in goals if goal['gameId']=='200' and goal['assistPlayerIds'])
            assert matching['goalieId']=='44' and matching['scorerId']=='998'
            assert matching['goalMouthTarget'] is None
            assert matching['shootingOrigin']=='Low Slot'
        finally:
            db.close()

    asyncio.run(exercise())
