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

def test_timeout_failure_is_attributed_and_never_a_source_pass(monkeypatch):
    errors=[requests.Timeout('synthetic slow provider')]
    fetched=Mock()
    def request(*_, **__):
        if errors:
            raise errors.pop()
        return fetched
    monkeypatch.setattr(requests,'get',request)
    async def exercise():
        async def slow_provider():
            return await asyncio.to_thread(deployment_sources.get,'https://nhl.com/lineups')
        with deployment_sources.deployment_request_refresh():
            report=await runner.observe_collector('slow-source',slow_provider())
            response=await asyncio.to_thread(deployment_sources.get,'https://nhl.com/lineups')
        assert report['status']=='SOURCE_EXCEPTION'
        assert report['errorType']=='Timeout'
        assert 'synthetic slow provider' in report['error']
        assert response is fetched
    asyncio.run(exercise())
