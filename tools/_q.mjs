const hits = grep('Roast|roast|birthCity|birth_city|Select date|Want Discover Premium|signupDraft|signup_draft|draftProfile|restoreSignup', 'tls_mobile/lib/**/*.dart');
return hits.slice(0,80).map(h=>h.path+':'+h.line+': '+h.text.trim()).join('\n');
