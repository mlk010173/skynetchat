#!/usr/bin/env python3
"""Validate the packaged catalog metadata; does not connect to any provider.

Taxonomia honesta (2026-12-31): 'ativo' só com adaptador real sem chave e
teste ao vivo (docs/conectores-publicos.md); o resto não finge conexão.
Metadados kind/access/usageNote vêm do patch de metadados (passo 1).
"""
import json
from pathlib import Path
root = Path(__file__).resolve().parents[1]
a = json.loads((root / 'integrations/registry.json').read_text(encoding='utf-8'))
b = json.loads((root / 'frontend/src/data/connectors.json').read_text(encoding='utf-8'))
assert a == b, 'Registry and frontend JSON must remain identical'
connectors = a['connectors']
assert a['total'] == len(connectors) == 568, 'total field does not match connector count'
ids = [c['id'] for c in connectors]
assert len(ids) == len(set(ids)), 'Duplicate connector IDs'
statuses = {'ativo', 'requer_chave', 'requer_instancia', 'invalido', 'catalog_only', 'capacidade_interna'}
assert all(c['status'] in statuses for c in connectors), 'Unknown status'
assert sum(a['contagem'].values()) == 568, 'contagem does not add up'
for c in connectors:
    if c['status'] == 'ativo':
        assert c['credentialsExpected'] is False and c['requiresSetup'] is False, c['id']
        assert isinstance(c.get('exemplo'), dict), f"{c['id']} active without test example"
    if c['status'] in ('requer_chave', 'requer_instancia'):
        assert c['credentialsExpected'] is True and c['requiresSetup'] is True, c['id']
assert all(isinstance(c['credentialsExpected'], bool) for c in connectors), 'credentialsExpected must be a boolean'
assert all(not c['officialDocsUrl'] or c['officialDocsUrl'].startswith('https://') for c in connectors), 'Non-HTTPS docs URL'
by_id = {c['id']: c for c in connectors}
assert by_id['openrouteservice']['credentialsExpected'] is True, 'OpenRouteService requires an API key'
assert by_id['openrouteservice'].get('access') == 'api_key', 'OpenRouteService access must be api_key'
for capability_id in ('mcp-server', 'http-api', 'webhooks', 'cron-scheduler'):
    assert by_id[capability_id].get('kind') == 'capability', f'{capability_id} must be a generic capability'
for conditional_id in ('open-meteo', 'bbc-rss', 'google-news-rss', 'nominatim', 'openstreetmap'):
    item = by_id[conditional_id]
    assert item.get('access') == 'conditional_terms' and item.get('usageNote'), f'{conditional_id} must disclose conditional terms'
print(f"OK: {len(connectors)} catalog items; unique IDs; JSON mirrors match; statuses {a['contagem']}.")
