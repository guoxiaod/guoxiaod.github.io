(() => {
  const main = document.querySelector('#main_content');
  const formatNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
  const formatPercent = new Intl.NumberFormat('zh-CN', {
    style: 'percent',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const calculators = {
    'sandbox-cost': ({ users, runs, share, minutes }) => {
      const always = users * 30 * 24;
      const onDemand = users * runs * 30 * (share / 100) * minutes / 60;
      const ratio = always ? onDemand / always : 0;
      return {
        always: formatNumber.format(always),
        onDemand: formatNumber.format(onDemand),
        reduction: always ? formatPercent.format(1 - ratio) : '—',
        alwaysBar: always ? always / Math.max(always, onDemand) * 100 : 0,
        onDemandBar: onDemand ? onDemand / Math.max(always, onDemand) * 100 : 0,
      };
    },
    'context-budget': ({ capacity, system, tools, reserve, current }) => {
      const available = capacity - system - tools - reserve;
      return {
        available: formatNumber.format(available),
        history: formatNumber.format(available - current),
      };
    },
    compaction: ({ messages }) => {
      const compacted = Math.max(0, Math.floor((messages - 50) / 50) * 50);
      return {
        compacted: formatNumber.format(compacted),
        remaining: formatNumber.format(messages - compacted),
        cursor: compacted ? formatNumber.format(compacted - 1) : 'NULL',
        batches: formatNumber.format(compacted / 50),
      };
    },
  };

  for (const form of main.querySelectorAll('form[data-rakazo-calculator]')) {
    const calculate = calculators[form.dataset.rakazoCalculator];
    const inputs = Array.from(form.querySelectorAll('input[type="number"]'));
    const outputs = form.querySelectorAll('output[name], meter[data-result]');

    const update = () => {
      const valid = inputs.every(input => input.validity.valid);
      const values = Object.fromEntries(inputs.map(input => [input.name, input.valueAsNumber]));
      const results = valid ? calculate(values) : {};

      for (const output of outputs) {
        if (output.tagName === 'METER') {
          output.value = results[output.dataset.result] ?? 0;
        } else {
          output.value = results[output.name] ?? '—';
        }
      }
    };

    form.addEventListener('submit', event => event.preventDefault());
    form.addEventListener('input', update);
    update();
  }

  const sync = main.querySelector('#event-sync');
  if (sync) {
    let stage = 0;
    const advance = sync.querySelector('[data-next]');
    const reset = sync.querySelector('[data-reset]');
    const status = sync.querySelector('[data-status]');
    const cursor = sync.querySelector('[data-cursor]');
    const stages = ['断开客户端并继续执行任务', '重新连接并重放事件', '已同步'];

    const update = () => {
      status.textContent = stage === 1 ? '客户端断开' : '客户端在线';
      status.toggleAttribute('data-offline', stage === 1);
      cursor.textContent = stage === 2 ? '105' : '102';
      advance.textContent = stages[stage];
      advance.disabled = stage === 2;
      reset.disabled = stage === 0;
      for (const row of sync.querySelectorAll('[data-visible-stage]')) {
        row.hidden = stage < Number(row.dataset.visibleStage);
      }
    };

    advance.addEventListener('click', () => { stage += 1; update(); });
    reset.addEventListener('click', () => { stage = 0; update(); advance.focus(); });
    update();
  }

  const tenant = main.querySelector('#tenant-isolation');
  if (tenant) {
    tenant.addEventListener('change', ({ target }) => {
      if (target.name !== 'tenant-space') return;
      for (const run of tenant.querySelectorAll('[data-space]')) {
        const visible = run.dataset.space === target.value;
        run.querySelector('[data-run-status]').textContent = visible ? '可见' : '过滤';
        run.querySelector('[data-run-label]').hidden = !visible;
        run.querySelector('[data-run-private]').hidden = visible;
      }
    });
  }

  function trackChecklist(checklist, checks, storageKey, update = () => {}) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey));
      if (Array.isArray(saved)) {
        checks.forEach((check, index) => { check.checked = saved[index] === true; });
      }
    } catch {
      // The checklist still works when browser storage is unavailable.
    }
    checklist.addEventListener('change', () => {
      update();
      try {
        localStorage.setItem(storageKey, JSON.stringify(checks.map(check => check.checked)));
      } catch {
        // The progress remains visible for this page visit.
      }
    });
    update();
  }

  const graduation = main.querySelector('#graduation-checklist');
  if (graduation) {
    const checks = Array.from(graduation.querySelectorAll('input[type="checkbox"]'));
    const progress = graduation.querySelector('progress');
    const count = graduation.querySelector('output');
    trackChecklist(graduation, checks, 'rakazo-graduation-checklist', () => {
      progress.value = checks.filter(check => check.checked).length;
      count.value = `${progress.value}/${checks.length}`;
    });
  }

  for (const [index, list] of Array.from(main.querySelectorAll('ul.task-list')).entries()) {
    const checks = Array.from(list.querySelectorAll(':scope > li > input.task-list-item-checkbox'));
    if (!checks.length) continue;
    for (const check of checks) {
      const item = check.parentElement;
      const label = document.createElement('label');
      const text = document.createElement('span');
      text.append(...Array.from(item.childNodes).filter(node => node !== check));
      label.append(check, text);
      item.append(label);
      check.disabled = false;
    }
    trackChecklist(list, checks, `rakazo-goals:${location.pathname}:${index}`);
  }

  for (const table of main.querySelectorAll('table')) {
    const wrapper = document.createElement('div');
    wrapper.className = 'rakazo-table-scroll';
    table.before(wrapper);
    wrapper.append(table);

    const title = table.dataset.rakazoSteps || '课程数据表';
    const resize = new ResizeObserver(() => {
      const scrolls = wrapper.scrollWidth > wrapper.clientWidth;
      if (scrolls) {
        wrapper.tabIndex = 0;
        wrapper.setAttribute('role', 'region');
        wrapper.setAttribute('aria-label', title);
      } else {
        wrapper.removeAttribute('tabindex');
        wrapper.removeAttribute('role');
        wrapper.removeAttribute('aria-label');
      }
    });
    resize.observe(wrapper);

    if (!table.classList.contains('rakazo-step-table')) continue;
    const rows = Array.from(table.tBodies[0].rows);
    const controls = document.createElement('div');
    controls.className = 'rakazo-controls';
    wrapper.before(controls);
    const previous = document.createElement('button');
    previous.type = 'button';
    previous.textContent = '上一步';
    const next = document.createElement('button');
    next.type = 'button';
    next.textContent = '下一步';
    const status = document.createElement('output');
    controls.append(previous, next, status);
    let step = 0;

    const update = () => {
      rows.forEach((row, index) => {
        if (index === step) row.setAttribute('aria-current', 'step');
        else row.removeAttribute('aria-current');
      });
      status.value = `${step + 1}/${rows.length} · ${rows[step].cells[0].textContent}`;
      previous.disabled = step === 0;
      next.disabled = step === rows.length - 1;
    };

    previous.addEventListener('click', () => { step -= 1; update(); });
    next.addEventListener('click', () => { step += 1; update(); });
    update();
  }
})();
